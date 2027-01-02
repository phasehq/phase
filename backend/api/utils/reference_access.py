"""Whether a secret's references lead to an environment someone can't read.

A sync resolves references without an account, so a reference carries the secret
it names to wherever the secret that holds it is sent. What someone writes, moves
or starts to sync may therefore only refer to environments they can read,
directly or through other references.

What is already stored and synced keeps working: a reference goes on resolving
after the access of whoever wrote it ends.
"""

from typing import NamedTuple, Optional

from django.apps import apps
from django.db.models import Q

from api.utils.access.permissions import user_has_permission
from api.utils.crypto import blake2b_digest, decrypt_asymmetric
from api.utils.secrets import (
    _REFERENCE_BODY_PATTERN,
    _classify_reference,
    decompose_path_and_key,
    get_or_compute_crypto_context,
    reference_target_environments,
)

# Secrets looked up in one query
BATCH = 500


class UnreadableReference(Exception):
    """A reference leads to an environment the caller can't read. `message` is
    written for them."""

    def __init__(self, message):
        super().__init__(message)
        self.message = message


def references_in(value):
    """The text between the braces of each reference in a value, once."""

    return dict.fromkeys(_REFERENCE_BODY_PATTERN.findall(value or ""))


class ReferenceWalk:
    """Follows references over the secrets as they are stored. All the values it
    is given are followed together, and each secret once, so the work is bounded
    by what is stored.

    `can_read` decides about an environment. With `strict`, a value's own
    reference that can't be followed counts as unreadable too.
    """

    def __init__(self, can_read, strict=False):
        self._can_read = can_read
        self.strict = strict
        self._contexts = {}
        self._unopened = set()
        self._names = {}
        self._environments = {}
        self._targets = {}
        self._readable = {}
        self._stored = {}

    def can_read(self, environment):
        # IDs as text: one that was just created still has a UUID
        env_id = str(environment.id)
        if env_id not in self._readable:
            self._readable[env_id] = self._can_read(environment)
        return self._readable[env_id]

    def open(self, environment, ciphertext):
        """The text of an encrypted value, or None if the server can't read it.
        What the server can't read, it can't resolve for a sync either."""

        try:
            _, public_key, private_key = self._context(environment)
            return decrypt_asymmetric(ciphertext, private_key, public_key)
        except Exception:
            return None

    def first_unreadable(self, values):
        """`values` are (text, the environment it stands in, references to leave
        out). Returns (its index, the reference) for a value of which a reference
        leads to an environment the caller can't read, or None."""

        for origin, _, targets, own in self._follow(values):
            if own and self.strict and not targets:
                return origin
            if not all(self.can_read(target) for target in targets or ()):
                return origin
        return None

    def leads_to(self, value, environment):
        """What a value refers to, directly or through other references."""

        return {
            node
            for _, body, targets, _ in self._follow([(value, environment, ())])
            for node in self._nodes(body, targets or ())
        }

    def names(self, body, environment):
        """What one reference refers to."""

        return self._nodes(body, self._targets_of(body, environment))

    @staticmethod
    def _nodes(body, targets):
        return {(str(target.id), _referenced_key(body)) for target in targets}

    def _follow(self, values):
        """Yields ((index, the value's own reference), the one it led to, the
        environments that one means, whether it is the value's own). What can't
        be read isn't followed. None for the environments says that a reference
        couldn't be followed any further."""

        found = [
            ((index, body), body, environment)
            for index, (value, environment, known) in enumerate(values)
            for body in references_in(value)
            if body not in known
        ]
        seen, own = set(), True
        while found:
            named = {}
            for origin, body, place in found:
                if _classify_reference(body) is None:
                    # Text that only looks like a reference
                    continue
                targets = self._targets_of(body, place)
                yield origin, body, targets, own
                key = _referenced_key(body)
                for target in targets:
                    env_id = str(target.id)
                    if (env_id, key) not in seen and self.can_read(target):
                        seen.add((env_id, key))
                        keys = named.setdefault(env_id, (target, {}))[1]
                        keys[key] = (origin, body)
            found = []
            for target, keys in named.values():
                stored = self._stored_values(target, keys)
                for key, (origin, body) in keys.items():
                    for value in stored.get(key, ()):
                        if value is None:
                            yield origin, body, None, own
                        found += [
                            (origin, inner, target) for inner in references_in(value)
                        ]
            own = False

    def _context(self, environment):
        if environment.id in self._unopened:
            raise ValueError("The server has no key for this environment")
        try:
            return get_or_compute_crypto_context(environment, self._contexts)
        except Exception:
            self._unopened.add(environment.id)
            raise

    def _targets_of(self, body, environment):
        """The environments a reference means. A name that is ambiguous or not
        there now can come to mean something else: one of two goes, or one that
        waits for its deletion is restored. So these are all it could mean. With
        `strict` it is the one that it resolves to now, if it does."""

        reference = _classify_reference(body)
        if reference is None:
            return []
        kind, *names = reference
        if kind == "local":
            return [environment]
        place = str(environment.app_id) if kind == "env" else None
        cached = (place, *names[:-1])
        if cached not in self._targets:
            if self.strict:
                try:
                    found = reference_target_environments(f"${{{body}}}", environment)
                except ValueError:
                    # A name that the database can't hold
                    found = []
                self._targets[cached] = [target for target in found if target]
            else:
                self._targets[cached] = self._meanings(place, names[:-1], environment)
        return self._targets[cached]

    def _meanings(self, app_id, names, environment):
        Environment = apps.get_model("api", "Environment")
        organisation_id = str(environment.app.organisation_id)
        if organisation_id not in self._names:
            index = self._names[organisation_id] = {}
            for env_id, *row in Environment.all_objects.filter(
                app__organisation_id=organisation_id
            ).values_list("id", "app_id", "app__name", "name"):
                in_app, app_name, name = str(row[0]), *row[1:]
                for fold in (str.upper, str.casefold):
                    for key in (
                        (in_app, fold(name)),
                        (None, fold(app_name), fold(name)),
                    ):
                        index.setdefault(key, {})[env_id] = None
        found = {}
        for fold in (str.upper, str.casefold):
            key = (app_id, *(fold(name) for name in names))
            found.update(self._names[organisation_id].get(key, {}))
        missing = [env_id for env_id in found if env_id not in self._environments]
        if missing:
            self._environments.update(
                Environment.all_objects.select_related("app__organisation").in_bulk(
                    missing
                )
            )
        return [
            self._environments[env_id]
            for env_id in found
            if env_id in self._environments
        ]

    def _stored_values(self, environment, keys):
        """The values of the secrets that `keys`, each a path and key, name in an
        environment. None for one that the server can't read."""

        Secret = apps.get_model("api", "Secret")
        try:
            salt, _, _ = self._context(environment)
        except Exception:
            return {key: [None] for key in keys}
        named = {}
        for composed_key in keys:
            path, key_name = decompose_path_and_key(composed_key)
            named[composed_key] = (
                path,
                (environment.id, blake2b_digest(key_name, salt)),
            )
        missing = list({secret for _, secret in named.values()} - self._stored.keys())
        for start in range(0, len(missing), BATCH):
            batch = missing[start : start + BATCH]
            self._stored.update({secret: {} for secret in batch})
            # Several can share a name for a while, and any of them can remain
            for path, digest, value in Secret.objects.filter(
                environment=environment,
                key_digest__in=[digest for _, digest in batch],
                deleted_at=None,
            ).values_list("path", "key_digest", "value"):
                in_paths = self._stored[environment.id, digest]
                in_paths.setdefault(path, []).append(self.open(environment, value))
        return {
            key: self._stored[secret].get(path, [])
            for key, (path, secret) in named.items()
        }


def _referenced_key(body):
    """The path and key a reference names, from the text between its braces."""

    if "." not in body:
        return body
    separator = body.find("::", 1)
    return body[body.find(".", separator + 3 if separator != -1 else 0) + 1 :]


class Write(NamedTuple):
    """A secret about to be created or changed, encrypted to its environment."""

    value: Optional[str]
    # What it is now. None for a new secret
    stored: Optional[str] = None
    # Whether it gets another path or key
    moves: bool = False
    key: Optional[str] = None


class ReferenceGuard:
    """Checks what a member or service account is about to do. Each check raises
    UnreadableReference if it would take a secret out of an environment that they
    can't read: without its key, or with a role that can't read secrets."""

    def __init__(self, account, is_service_account=False):
        self.account = account
        self.is_service_account = is_service_account

    def can_read_secrets(self, environment):
        """An environment that waits to be deleted counts as it would once
        restored."""

        EnvironmentKey = apps.get_model("api", "EnvironmentKey")
        organisation = environment.app.organisation
        holder = (
            {
                "service_account": self.account,
                "service_account__organisation": organisation,
                "service_account__deleted_at": None,
            }
            if self.is_service_account
            else {
                "user__user": self.account,
                "user__organisation": organisation,
                "user__deleted_at": None,
            }
        )
        return EnvironmentKey.objects.filter(
            environment_id=environment.id, deleted_at=None, **holder
        ).exists() and user_has_permission(
            self.account,
            "read",
            "Secrets",
            organisation,
            True,
            self.is_service_account,
            app=environment.app,
        )

    def check_writes(self, environment, writes):
        """Before secrets of an environment are created or changed.

        What a secret already refers to stays allowed, unless the secret moves:
        another sync may read it there, and other references may find it."""

        # Who may write here without reading can still refer to what is here
        walk = ReferenceWalk(
            lambda other: str(other.id) == str(environment.id)
            or self.can_read_secrets(other)
        )
        writes = [
            write for write in writes if write.moves or write.value != write.stored
        ]
        befores = [
            walk.open(environment, write.stored) if write.stored else None
            for write in writes
        ]
        # Leaving out what is already there saves the walk below for most edits
        values = [
            (
                walk.open(environment, write.value),
                environment,
                () if write.moves else references_in(before),
            )
            for write, before in zip(writes, befores)
        ]
        while (found := walk.first_unreadable(values)) is not None:
            index, body = found
            write, before = writes[index], befores[index]
            text, _, known = values[index]
            if before and not write.moves:
                # A value that was read with its references resolved, and is sent
                # back, names what they led to
                led_to = walk.leads_to(before, environment)
                same = {
                    other
                    for other in references_in(text)
                    if walk.names(other, environment) <= led_to
                }
                if body in same:
                    values[index] = (text, environment, {*known, *same})
                    continue
            if before and body in references_in(before):
                name = write.key and walk.open(environment, write.key)
                raise UnreadableReference(
                    f"You can't move or rename {name or 'this secret'}, because it "
                    "refers to an environment you can't read."
                )
            raise UnreadableReference(
                f"You can't save the reference ${{{_shortened(body)}}}, because it "
                "leads to an environment you can't read."
            )

    def check_move(self, environment, path):
        """Before a folder is moved or renamed with everything inside it."""

        Secret = apps.get_model("api", "Secret")
        inside = Secret.objects.filter(
            Q(path=path) | Q(path__startswith=path + "/"),
            environment=environment,
            deleted_at=None,
        )
        self.check_writes(
            environment,
            [
                Write(value, value, True, key)
                for key, value in inside.values_list("key", "value")
            ],
        )

    def check_sync(self, environment, path):
        """Before someone decides where the secrets of a folder are sent."""

        walk = ReferenceWalk(self.can_read_secrets)
        if not walk.can_read(environment):
            raise UnreadableReference(
                "You can't sync this environment, because you don't have permission "
                "to read its secrets."
            )
        self._check_stored(
            walk,
            {"environment": environment, "path": path},
            "You can't sync this folder, because {key} refers to an environment you "
            "can't read.",
        )

    def check_app(self, app):
        """Before the server gets the keys of an app, which lets references in
        its secrets resolve."""

        walk = ReferenceWalk(
            lambda other: str(other.app_id) == str(app.id)
            or self.can_read_secrets(other)
        )
        self._check_stored(
            walk,
            {"environment__app": app},
            "You can't enable this, because {key} in {environment} refers to an "
            "environment you can't read.",
        )

    @staticmethod
    def _check_stored(walk, where, message):
        Secret = apps.get_model("api", "Secret")
        secrets = list(
            Secret.objects.filter(deleted_at=None, **where).select_related(
                "environment__app__organisation"
            )
        )
        found = walk.first_unreadable(
            [
                (walk.open(secret.environment, secret.value), secret.environment, ())
                for secret in secrets
            ]
        )
        if found is not None:
            secret = secrets[found[0]]
            raise UnreadableReference(
                message.format(
                    key=walk.open(secret.environment, secret.key) or "a secret",
                    environment=secret.environment.name,
                )
            )


def _shortened(body):
    return body if len(body) <= 100 else body[:100] + "…"
