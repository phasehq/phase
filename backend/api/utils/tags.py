"""Organisation tags: naming rules, and the changes that reach every secret
carrying a tag (delete, merge)."""

import hashlib
import re

from django.db import connection, transaction
from django.db.models import Count, F, Q
from django.utils import timezone

from api.models import Secret, SecretEvent, SecretTag
from api.utils.audit_logging import log_secret_events_bulk

TAG_NAME_MAX_LEN = 64
HEX_COLOR_REGEX = r"^#[0-9a-fA-F]{6}$"

_BATCH_SIZE = 500


class TagError(ValueError):
    """A tag change that can't be made; the message is safe to show the caller."""


def clean_tag_name(name):
    """A tag name as it is stored, or a TagError naming what is wrong with it."""
    name = " ".join((name or "").split())
    if not name:
        raise TagError("Tag name can't be empty.")
    if len(name) > TAG_NAME_MAX_LEN:
        raise TagError(f"Tag name can't be longer than {TAG_NAME_MAX_LEN} characters.")
    # The secrets API takes the tags to filter by as a comma-separated list
    if "," in name:
        raise TagError("Tag name can't contain a comma.")
    return name


def clean_tag_color(color):
    color = (color or "").strip()
    if not re.match(HEX_COLOR_REGEX, color):
        raise TagError("Tag color must be a hex value like #10b981")
    return color.lower()


def live_tags(organisation):
    return SecretTag.objects.filter(organisation=organisation, deleted_at__isnull=True)


# A secret counts while it, its environment and its app aren't deleted
_IN_USE = Q(
    secret__deleted_at__isnull=True,
    secret__environment__deleted_at__isnull=True,
    secret__environment__is_deleted=False,
    secret__environment__app__deleted_at__isnull=True,
    secret__environment__app__is_deleted=False,
)


def with_usage(tags):
    """Annotate tags with how many secrets carry each, and across how many apps."""
    return tags.annotate(
        secret_count=Count("secret", filter=_IN_USE, distinct=True),
        app_count=Count("secret__environment__app", filter=_IN_USE, distinct=True),
    )


def find_tag_named(organisation, name, exclude_id=None):
    """The organisation's tag with this name in any letter case, preferring
    the same case. Older data can hold names that differ only by case."""
    matches = live_tags(organisation).filter(name__iexact=name)
    if exclude_id is not None:
        matches = matches.exclude(id=exclude_id)
    matches = list(matches.order_by("created_at", "id"))
    for tag in matches:
        if tag.name == name:
            return tag
    return matches[0] if matches else None


def tags_named(organisation, names):
    """The organisation's tags matching any of the names, in any letter case."""
    names = [name.strip() for name in names or [] if isinstance(name, str)]
    names = [name for name in names if name]
    if not names:
        return SecretTag.objects.none()
    query = Q()
    for name in names:
        query |= Q(name__iexact=name)
    return live_tags(organisation).filter(query)


def lock_tag_names(organisation):
    """Serialise changes to an organisation's tag names until the transaction
    ends, so two requests can't both claim one name."""
    digest = hashlib.sha256(f"secret-tag-names:{organisation.pk}".encode()).digest()
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT pg_advisory_xact_lock(%s)",
            [int.from_bytes(digest[:8], "big", signed=True)],
        )


def get_or_create_tag(organisation, name):
    """The organisation's tag with this (clean) name, created without a color
    when there is none."""
    tag = find_tag_named(organisation, name)
    if tag is not None:
        return tag
    with transaction.atomic():
        lock_tag_names(organisation)
        tag = find_tag_named(organisation, name)
        if tag is None:
            tag = SecretTag.objects.create(organisation=organisation, name=name, color="")
    return tag


def create_tag(organisation, name, color):
    name, color = clean_tag_name(name), clean_tag_color(color)
    with transaction.atomic():
        lock_tag_names(organisation)
        _refuse_taken_name(organisation, name)
        return SecretTag.objects.create(organisation=organisation, name=name, color=color)


def update_tag(tag, name=None, color=None):
    """Rename or recolor a tag. Returns the tag with (old_values, new_values),
    which hold only what changed and are empty when nothing did."""
    old, new = {}, {}
    with transaction.atomic():
        tag = _lock_tags([tag.id])[0]
        if name is not None:
            name = clean_tag_name(name)
            if name != tag.name:
                lock_tag_names(tag.organisation)
                _refuse_taken_name(tag.organisation, name, exclude_id=tag.id)
                old["name"], new["name"] = tag.name, name
                tag.name = name
        if color is not None:
            color = clean_tag_color(color)
            if color != tag.color:
                old["color"], new["color"] = tag.color, color
                tag.color = color
        if new:
            tag.save(update_fields=[*new, "updated_at"])
    return tag, old, new


def _refuse_taken_name(organisation, name, exclude_id=None):
    taken = find_tag_named(organisation, name, exclude_id=exclude_id)
    if taken is not None:
        raise TagError(f'A tag named "{taken.name}" already exists.')


def delete_tag(tag, **event_actor):
    """Soft-delete a tag and take it off every secret. Earlier secret events
    keep it, so a secret's history still shows the tag it had. Returns how
    many secrets it was removed from."""
    with transaction.atomic():
        tag = _lock_tags([tag.id])[0]
        untagged = _retag_secrets([tag], None, **event_actor)
        _soft_delete([tag])
    return untagged


def merge_tags(sources, target, **event_actor):
    """Move every secret carrying one of ``sources`` onto ``target`` and
    soft-delete the sources. Returns how many secrets changed."""
    with transaction.atomic():
        locked = {
            locked_tag.id: locked_tag
            for locked_tag in _lock_tags([target.id, *(source.id for source in sources)])
        }
        sources = [locked[source.id] for source in sources]
        retagged = _retag_secrets(sources, locked[target.id], **event_actor)
        _soft_delete(sources)
    return retagged


def _lock_tags(tag_ids):
    """Lock live tags in id order. no_key, so secret writes that only reference
    the tags aren't held up."""
    tags = list(
        SecretTag.objects.select_for_update(no_key=True)
        .filter(id__in=tag_ids, deleted_at__isnull=True)
        .order_by("id")
    )
    if len(tags) != len(set(tag_ids)):
        raise TagError("Tag not found.")
    return tags


def _soft_delete(tags):
    now = timezone.now()
    SecretTag.objects.filter(id__in=[tag.id for tag in tags]).update(
        deleted_at=now, updated_at=now
    )
    for tag in tags:
        tag.deleted_at = now


def _retag_secrets(removed, replacement, *, org_member=None, ip_address=None, user_agent=None):
    """Take the ``removed`` tags off every secret, adding ``replacement`` in
    their place when given. Each secret that isn't deleted gets a new version
    and an update event, as an edit of its tags would."""
    through = Secret.tags.through
    removed_ids = [tag.id for tag in removed]
    secret_ids = sorted(
        set(
            through.objects.filter(secrettag_id__in=removed_ids).values_list(
                "secret_id", flat=True
            )
        )
    )

    changed = 0
    for start in range(0, len(secret_ids), _BATCH_SIZE):
        batch = secret_ids[start : start + _BATCH_SIZE]
        # Secret rows in id order, then their tag rows, as a secret edit locks them
        list(
            Secret.objects.select_for_update(no_key=True)
            .filter(id__in=batch)
            .order_by("id")
            .values_list("id", flat=True)
        )
        live = Secret.objects.filter(id__in=batch, deleted_at__isnull=True)
        live.update(version=F("version") + 1, updated_at=timezone.now())

        through.objects.filter(secret_id__in=batch, secrettag_id__in=removed_ids).delete()
        if replacement is not None:
            through.objects.bulk_create(
                [
                    through(secret_id=secret_id, secrettag_id=replacement.id)
                    for secret_id in batch
                ],
                ignore_conflicts=True,
            )

        secrets = list(live.select_related("environment", "folder").order_by("id"))
        log_secret_events_bulk(
            secrets, SecretEvent.UPDATE, org_member, None, ip_address, user_agent
        )
        changed += len(secrets)
    return changed
