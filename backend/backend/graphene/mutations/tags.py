import graphene
from django.db import transaction
from graphql import GraphQLError

from api.models import AuditEvent, Organisation, OrganisationMember, SecretTag
from api.utils.access.permissions import user_has_permission, user_is_org_member
from api.utils.audit_logging import get_actor_info_from_graphql, record_audit_event
from api.utils.rest import get_resolver_request_meta
from api.utils.tags import (
    TagError,
    create_tag,
    delete_tag,
    live_tags,
    merge_tags,
    update_tag,
    with_usage,
)
from backend.graphene.types import SecretTagType


def _tag_for(info, tag_id, *actions):
    """The live tag, once the caller's role allows every action on Tags."""
    tag = SecretTag.objects.filter(id=tag_id, deleted_at__isnull=True).first()
    # One answer for a missing tag and another organisation's
    if tag is None or not user_is_org_member(
        info.context.user.userId, tag.organisation_id
    ):
        raise GraphQLError("Tag not found")
    for action in actions:
        if not user_has_permission(info.context.user, action, "Tags", tag.organisation):
            raise GraphQLError(f"You don't have permission to {action} tags")
    return tag


def _tag_metadata(tag):
    return {"name": tag.name, "color": tag.color}


def _audit(info, organisation, event_type, tag, **fields):
    actor_type, actor_id, actor_metadata = get_actor_info_from_graphql(
        info, organisation=organisation
    )
    ip_address, user_agent = get_resolver_request_meta(info.context)
    record_audit_event(
        organisation=organisation,
        event_type=event_type,
        resource_type=AuditEvent.TAG,
        resource_id=tag.id,
        actor_type=actor_type,
        actor_id=actor_id,
        actor_metadata=actor_metadata,
        ip_address=ip_address,
        user_agent=user_agent,
        **fields,
    )


def _secret_event_actor(info, organisation):
    ip_address, user_agent = get_resolver_request_meta(info.context)
    return {
        "org_member": OrganisationMember.objects.get(
            user=info.context.user, organisation=organisation, deleted_at=None
        ),
        "ip_address": ip_address,
        "user_agent": user_agent,
    }


def _secrets(count):
    return f"{count} secret" if count == 1 else f"{count} secrets"


class CreateSecretTagMutation(graphene.Mutation):
    class Arguments:
        org_id = graphene.ID(required=True)
        name = graphene.String(required=True)
        color = graphene.String(required=True)

    tag = graphene.Field(SecretTagType)

    @classmethod
    def mutate(cls, root, info, org_id, name, color):
        if not user_is_org_member(info.context.user.userId, org_id):
            raise GraphQLError("You don't have permission to perform this action")

        org = Organisation.objects.get(id=org_id)

        try:
            with transaction.atomic():
                tag = create_tag(org, name, color)
                _audit(
                    info,
                    org,
                    AuditEvent.CREATE,
                    tag,
                    resource_metadata=_tag_metadata(tag),
                    description=f'Created tag "{tag.name}"',
                )
        except TagError as error:
            raise GraphQLError(str(error))

        return CreateSecretTagMutation(tag=tag)


class UpdateSecretTagMutation(graphene.Mutation):
    class Arguments:
        tag_id = graphene.ID(required=True)
        name = graphene.String()
        color = graphene.String()

    tag = graphene.Field(SecretTagType)

    @classmethod
    def mutate(cls, root, info, tag_id, name=None, color=None):
        tag = _tag_for(info, tag_id, "update")

        try:
            with transaction.atomic():
                tag, old_values, new_values = update_tag(tag, name=name, color=color)
                if new_values:
                    renamed = "name" in new_values
                    _audit(
                        info,
                        tag.organisation,
                        AuditEvent.UPDATE,
                        tag,
                        resource_metadata=_tag_metadata(tag),
                        old_values=old_values,
                        new_values=new_values,
                        description=(
                            f'Renamed tag "{old_values["name"]}" to "{tag.name}"'
                            if renamed
                            else f'Updated tag "{tag.name}"'
                        ),
                    )
        except TagError as error:
            raise GraphQLError(str(error))

        return UpdateSecretTagMutation(tag=tag)


class DeleteSecretTagMutation(graphene.Mutation):
    class Arguments:
        tag_id = graphene.ID(required=True)

    ok = graphene.Boolean()
    secrets_updated = graphene.Int()

    @classmethod
    def mutate(cls, root, info, tag_id):
        tag = _tag_for(info, tag_id, "delete")
        org = tag.organisation

        try:
            with transaction.atomic():
                untagged = delete_tag(tag, **_secret_event_actor(info, org))
                _audit(
                    info,
                    org,
                    AuditEvent.DELETE,
                    tag,
                    resource_metadata={**_tag_metadata(tag), "secrets_updated": untagged},
                    description=(
                        f'Deleted tag "{tag.name}" and removed it from {_secrets(untagged)}'
                    ),
                )
        except TagError as error:
            raise GraphQLError(str(error))

        return DeleteSecretTagMutation(ok=True, secrets_updated=untagged)


class MergeSecretTagsMutation(graphene.Mutation):
    """Moves the secrets of the source tags onto the target, then deletes the sources."""

    class Arguments:
        source_tag_ids = graphene.List(graphene.NonNull(graphene.ID), required=True)
        target_tag_id = graphene.ID(required=True)

    tag = graphene.Field(SecretTagType)
    secrets_updated = graphene.Int()

    @classmethod
    def mutate(cls, root, info, source_tag_ids, target_tag_id):
        target = _tag_for(info, target_tag_id, "update", "delete")
        org = target.organisation

        source_ids = list(dict.fromkeys(str(tag_id) for tag_id in source_tag_ids))
        if not source_ids:
            raise GraphQLError("Choose at least one tag to merge")
        if str(target.id) in source_ids:
            raise GraphQLError("A tag can't be merged into itself")

        sources = list(live_tags(org).filter(id__in=source_ids))
        if len(sources) != len(source_ids):
            raise GraphQLError("Tag not found")
        sources.sort(key=lambda tag: source_ids.index(str(tag.id)))

        try:
            with transaction.atomic():
                retagged = merge_tags(sources, target, **_secret_event_actor(info, org))
                merged = [{"id": str(source.id), **_tag_metadata(source)} for source in sources]
                for source in sources:
                    _audit(
                        info,
                        org,
                        AuditEvent.DELETE,
                        source,
                        resource_metadata={
                            **_tag_metadata(source),
                            "merged_into": {"id": str(target.id), "name": target.name},
                        },
                        description=f'Merged tag "{source.name}" into "{target.name}"',
                    )
                names = ", ".join(f'"{source.name}"' for source in sources)
                _audit(
                    info,
                    org,
                    AuditEvent.UPDATE,
                    target,
                    resource_metadata={
                        **_tag_metadata(target),
                        "merged": merged,
                        "secrets_updated": retagged,
                    },
                    description=(
                        f'Merged {names} into tag "{target.name}", '
                        f"updating {_secrets(retagged)}"
                    ),
                )
        except TagError as error:
            raise GraphQLError(str(error))

        tag = with_usage(live_tags(org).filter(id=target.id)).first()
        return MergeSecretTagsMutation(tag=tag, secrets_updated=retagged)
