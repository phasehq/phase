"""Application secrets for Agents, through app Connections.

The Console decides each Agent token call from the active grants, so a revocation
applies to the next call.
"""

import logging
from dataclasses import dataclass

from django.db import transaction
from django.db.models import Exists, OuterRef
from django.utils import timezone
from django.utils.dateparse import parse_datetime

from api.models import (
    Agent,
    AgentConnection,
    AgentConnectionEnvironment,
    AgentEnvironmentKey,
    AgentWorkflow,
    AgentWorkflowGrant,
    App,
    Environment,
    EnvironmentKey,
    ServerEnvironmentKey,
)
from api.utils.access.permissions import (
    role_has_global_access,
    role_has_permission,
    user_can_access_environment,
    user_has_permission,
)
from api.utils.agent_access import RENEWAL_WINDOW, iso_timestamp
from api.utils.asset_visibility import asset_visibility
from api.utils.agent_config import APP_SERVICE_TYPE
from api.utils.agent_config.access_policy import (
    PolicyError,
    full_policy,
    live_temporary_allows,
    validate_policy,
)
from api.utils.crypto import validate_encrypted_string
from api.utils.keys import server_wrap_env_key_for_member


logger = logging.getLogger(__name__)

APP_CLASSES = ("read", "create", "update", "delete")
WRITE_CLASSES = ("create", "update", "delete")
# The class of a call to the secrets API, from its method.
METHOD_CLASSES = {"GET": "read", "POST": "create", "PUT": "update", "DELETE": "delete"}
# What each access level an Agent may ask for covers.
ACCESS_LEVELS = {"read": ("read",), "read_write": APP_CLASSES}
MAX_ENVIRONMENTS = 20
# Reads allowed, writes ask: what a new app Connection starts with.
DEFAULT_POLICY = {
    "version": 1,
    "default": "allow",
    "rules": [{"class": name, "effect": "ask"} for name in WRITE_CLASSES],
}
SSE_REQUIRED_MESSAGE = (
    "This app is end-to-end encrypted, so this API cannot serve its secrets in "
    "plain text. The Phase CLI reads them through the end-to-end secrets API."
)
_EFFECT_ORDER = ("block", "ask", "allow")


class AppAccessError(ValueError):
    """An app Connection, or access to one, cannot be given as asked."""

    def __init__(self, message, *, code="invalid_app_access", not_found=False):
        super().__init__(message)
        self.code = code
        self.not_found = not_found


def ordered_classes(classes):
    return [name for name in APP_CLASSES if name in set(classes)]


def describe_classes(classes):
    """``create, update and delete`` for a reader."""

    names = ordered_classes(classes)
    if len(names) < 2:
        return "".join(names)
    return f"{', '.join(names[:-1])} and {names[-1]}"


def validate_app_policy(policy):
    """An app Connection's policy: rules by class, and only the four classes
    the secrets API has."""

    checked = validate_policy(policy)
    for index, rule in enumerate(checked.get("rules", [])):
        if rule.get("class") not in APP_CLASSES:
            raise PolicyError(
                f"policy.rules[{index}]: an app Connection's rules each name "
                "one class: read, create, update or delete"
            )
    return checked


def class_effect(stored_policy, name):
    """What a Connection's policy says about one class: the strictest rule
    that names it, or the default."""

    policy = full_policy(stored_policy)
    effects = {
        rule["effect"] for rule in policy["rules"] if rule.get("class") == name
    }
    for effect in _EFFECT_ORDER:
        if effect in effects:
            return effect
    return policy["default"]


def blocked_classes(stored_policy, classes):
    return [
        name
        for name in ordered_classes(classes)
        if class_effect(stored_policy, name) == "block"
    ]


def released_classes(stored_policy, temporary_classes=()):
    """The classes a grant gives: what the policy allows, and what a temporary
    allow lifts from ``ask``."""

    return {
        name
        for name in APP_CLASSES
        if class_effect(stored_policy, name) == "allow"
        or (name in temporary_classes and class_effect(stored_policy, name) == "ask")
    }


def _allow_expiry(entry):
    value = entry.get("expiresAt")
    try:
        return parse_datetime(value) if isinstance(value, str) else None
    except ValueError:
        return None


def grant_access(grant, now=None):
    """The effect of each class on one grant at this moment.

    A temporary allow lifts an ``ask`` (reported with ``until``) but never a ``block``.
    """

    now = now or timezone.now()
    allows = live_temporary_allows(grant.temporary_allows, now)
    access = {}
    for name in APP_CLASSES:
        effect = class_effect(grant.connection.policy, name)
        entry = {"effect": effect}
        if effect == "ask":
            until = max(
                (
                    _allow_expiry(allow)
                    for allow in allows
                    if allow.get("class") == name
                ),
                default=None,
            )
            if until is not None:
                entry = {"effect": "allow", "until": iso_timestamp(until)}
        access[name] = entry
    return access


def app_grants(workflow, now=None):
    """The Workflow's grants of app Connections that are in force."""

    return AgentWorkflowGrant.objects.active(now or timezone.now()).filter(
        workflow=workflow,
        organisation_id=workflow.organisation_id,
        connection__service_type=APP_SERVICE_TYPE,
        connection__deleted_at__isnull=True,
        connection__state=AgentConnection.ACTIVE,
        connection__app__isnull=False,
        connection__app__organisation_id=workflow.organisation_id,
    )


def _covering(queryset, environment):
    return (
        queryset.filter(
            connection__app_id=environment.app_id,
            connection__app_environments__environment=environment,
        )
        .select_related("connection")
        .distinct()
        .order_by("created_at", "id")
    )


def connection_environments(connection, include_pending_deletion=False):
    manager = (
        Environment.all_objects if include_pending_deletion else Environment.objects
    )
    return list(
        manager.filter(agent_connections__connection=connection).order_by(
            "index", "name", "id"
        )
    )


def _environment_entry(environment):
    return {
        "id": str(environment.id),
        "name": environment.name,
        "env_type": environment.env_type,
    }


def app_access_entries(workflow, now=None, *, keys=False):
    """What a Workflow can use right now, one entry per grant, in the
    runtime API's snake_case spelling.

    With ``keys``, each entry also says how its app is encrypted and carries the Agent's key copies.
    """

    now = now or timezone.now()
    grants = list(
        app_grants(workflow, now)
        .select_related("connection__app")
        .order_by("created_at", "id")
    )
    entries = [
        {
            "connection_id": str(grant.connection_id),
            "connection_name": grant.connection.name,
            "grant_id": str(grant.id),
            "app": {
                "id": str(grant.connection.app_id),
                "name": grant.connection.app.name,
            },
            "environments": [
                _environment_entry(environment)
                for environment in connection_environments(grant.connection)
            ],
            "access": grant_access(grant, now),
            "grant_expires_at": iso_timestamp(grant.expires_at),
        }
        for grant in grants
    ]
    if keys:
        _add_environment_keys(workflow, grants, entries, now)
    return entries


def _agent_copies(workflow):
    return {
        str(copy.environment_id): copy
        for copy in AgentEnvironmentKey.objects.filter(agent_id=workflow.agent_id)
    }


def _add_environment_keys(workflow, grants, entries, now):
    copies = _agent_copies(workflow)
    if _seal_missing_server_copies(workflow, grants, entries, copies, now):
        copies = _agent_copies(workflow)
    readable = readable_environment_ids(workflow, now)
    for grant, entry in zip(grants, entries):
        entry["encryption"] = "SSE" if grant.connection.app.sse_enabled else "E2E"
        for environment in entry["environments"]:
            copy = copies.get(environment["id"])
            if copy is None:
                continue
            environment["identity_key"] = copy.identity_key
            environment["wrapped_salt"] = copy.wrapped_salt
            if environment["id"] in readable:
                environment["wrapped_seed"] = copy.wrapped_seed


def _seal_missing_server_copies(workflow, grants, entries, copies, now):
    """Make the copies the Agent lacks of the environments of server-side
    encrypted apps it is granted, as for a grant made before the server made
    copies. Returns whether it made any."""

    wanted = {
        str(grant.id): {environment["id"] for environment in entry["environments"]}
        - set(copies)
        for grant, entry in zip(grants, entries)
        if grant.connection.app.sse_enabled
    }
    # One without a server key gets no copy; the others still do.
    keyed = Environment.objects.in_bulk(
        list(
            ServerEnvironmentKey.objects.filter(
                environment_id__in=set().union(*wanted.values()),
                deleted_at__isnull=True,
            ).values_list("environment_id", flat=True)
        )
    )
    if not keyed:
        return False
    try:
        seal_server_copies_under_grants(
            workflow.agent,
            {
                grant_id: [keyed[key] for key in missing if key in keyed]
                for grant_id, missing in wanted.items()
            },
            now,
        )
    except Exception:
        # The listing still serves every copy the Agent holds.
        logger.exception("Could not make an Agent's environment key copies")
        return False
    return True


def _expired_grants(workflow, now):
    return (
        AgentWorkflowGrant.objects.filter(workflow=workflow)
        .expired(now)
        .filter(
            expires_at__gt=now - RENEWAL_WINDOW,
            connection__service_type=APP_SERVICE_TYPE,
            connection__deleted_at__isnull=True,
            connection__state=AgentConnection.ACTIVE,
            connection__app__isnull=False,
        )
    )


def expired_app_access(workflow, now=None):
    """App Connections this Workflow lost to an expiry in the renewal window
    and has not been granted again, newest first."""

    now = now or timezone.now()
    held = set(app_grants(workflow, now).values_list("connection_id", flat=True))
    listed = {}
    for grant in (
        _expired_grants(workflow, now)
        .select_related("connection__app")
        .order_by("-expires_at", "id")
    ):
        if grant.connection_id in held or grant.connection_id in listed:
            continue
        listed[grant.connection_id] = {
            "connection_id": str(grant.connection_id),
            "connection_name": grant.connection.name,
            "app": {
                "id": str(grant.connection.app_id),
                "name": grant.connection.app.name,
            },
            "expired_at": iso_timestamp(grant.expires_at),
        }
    return list(listed.values())


@dataclass
class Decision:
    """The answer to one call: ``allow``, ``ask``, ``block``, or ``missing``
    / ``expired`` when no grant covers the environment."""

    effect: str
    access_class: str
    grant: AgentWorkflowGrant | None = None
    until: str | None = None


def decide(workflow, environment, access_class, now=None):
    """Decide one call of a class in an environment for a Workflow.

    Allowed if any covering grant allows it, else ``ask`` if any asks, else blocked.
    """

    now = now or timezone.now()
    grants = list(_covering(app_grants(workflow, now), environment))
    if not grants:
        expired = (
            _covering(_expired_grants(workflow, now), environment)
            .order_by("-expires_at", "id")
            .first()
        )
        if expired is not None:
            return Decision("expired", access_class, expired)
        return Decision("missing", access_class)
    answers = [(grant, grant_access(grant, now)[access_class]) for grant in grants]
    for effect in ("allow", "ask", "block"):
        for grant, entry in answers:
            if entry["effect"] == effect:
                return Decision(effect, access_class, grant, entry.get("until"))
    raise AssertionError("unreachable")


def readable_environment_ids(workflow, now=None):
    """Environments whose secrets this Workflow may read right now."""

    now = now or timezone.now()
    readable = set()
    for grant in app_grants(workflow, now).select_related("connection"):
        if grant_access(grant, now)["read"]["effect"] == "allow":
            readable.update(
                str(environment_id)
                for environment_id in AgentConnectionEnvironment.objects.filter(
                    connection_id=grant.connection_id,
                    environment__app_id=grant.connection.app_id,
                ).values_list("environment_id", flat=True)
            )
    return readable


class AgentSecretsReader:
    """The account a secret reference is checked against for an Agent: it
    reaches an environment only while the Workflow may read it."""

    def __init__(self, workflow, now=None):
        self.workflow = workflow
        self.now = now or timezone.now()
        self._readable = None

    def can_read_environment(self, environment_id):
        if self._readable is None:
            self._readable = readable_environment_ids(self.workflow, self.now)
        return str(environment_id) in self._readable


# Requests an Agent can send to get past a refusal, in the wire's spelling.


def _title(text):
    # Request titles are capped at 120 characters.
    return text if len(text) <= 120 else f"{text[:119].rstrip()}…"


def app_access_request(environment, access_class):
    level = "Read" if access_class == "read" else "Read and write"
    return {
        "kind": "setup",
        "title": _title(
            f"{level} secrets in {environment.app.name} ({environment.name})"
        ),
        "action": {
            "type": "agent_connection.app_access",
            "version": 1,
            "appId": str(environment.app_id),
            "environments": [environment.name],
            "access": "read" if access_class == "read" else "read_write",
        },
    }


def renew_request(grant):
    return {
        "kind": "access_change",
        "title": _title(f"Renew access to {grant.connection.name}"),
        "action": {
            "type": "agent_grant.renew",
            "version": 1,
            "connectionId": str(grant.connection_id),
        },
    }


def allow_request(grant, classes):
    return {
        "kind": "access_change",
        "title": _title(
            f"Allow {describe_classes(classes)} secrets on {grant.connection.name}"
        ),
        "action": {
            "type": "agent_grant.allow",
            "version": 1,
            "connectionId": str(grant.connection_id),
            "allow": {"classes": list(classes)},
        },
    }


# Choosing an app and its environments, and who may give an Agent access.


def resolve_app(organisation_id, *, app_id=None, app_name=None):
    """The organisation's app named by id, or by an exact name in any case."""

    apps = App.objects.filter(
        organisation_id=organisation_id, is_deleted=False, deleted_at__isnull=True
    )
    if app_id is not None:
        if not isinstance(app_id, str) or not app_id or len(app_id) > 64:
            raise AppAccessError("appId must be an app identifier.")
        app = apps.filter(id=app_id).first()
    else:
        if not isinstance(app_name, str) or not app_name.strip() or len(app_name) > 64:
            raise AppAccessError("appName must contain 1-64 characters.")
        matches = list(apps.filter(name__iexact=app_name.strip())[:2])
        if len(matches) > 1:
            raise AppAccessError(
                f"More than one app is named '{app_name.strip()}'; name it by appId.",
                code="app_name_ambiguous",
            )
        app = matches[0] if matches else None
    if app is None:
        raise AppAccessError(
            "No app with that name or id exists in this organisation.",
            code="app_not_found",
            not_found=True,
        )
    return app


def resolve_environments(app, values, *, names=False, name_app=False):
    """The app's environments a list names, by id or, with ``names``, by
    exact name in any case. With server-side encryption each needs a server
    key. A refusal names the app only with ``name_app``, for a caller known to
    see it."""

    label = "environments" if names else "environmentIds"
    if (
        not isinstance(values, list)
        or not values
        or any(not isinstance(value, str) or not value or len(value) > 64 for value in values)
    ):
        raise AppAccessError(f"{label} must list at least one environment.")
    if len(values) > MAX_ENVIRONMENTS:
        raise AppAccessError(
            f"{label} may list at most {MAX_ENVIRONMENTS} environments.",
            code="too_many_environments",
        )
    candidates = list(Environment.objects.filter(app=app, deleted_at__isnull=True))
    chosen = []
    for value in values:
        match = next(
            (environment for environment in candidates if str(environment.id) == value),
            None,
        )
        if match is None and names:
            match = next(
                (
                    environment
                    for environment in candidates
                    if environment.name.lower() == value.strip().lower()
                ),
                None,
            )
        if match is None:
            named = f"The app '{app.name}'" if name_app else "The app"
            raise AppAccessError(
                f"{named} has no environment '{value}'.",
                code="environment_not_found",
                not_found=True,
            )
        if match in chosen:
            raise AppAccessError(f"{label} names '{match.name}' more than once.")
        chosen.append(match)
    if app.sse_enabled:
        keyed = set(
            ServerEnvironmentKey.objects.filter(
                environment__in=chosen, deleted_at__isnull=True
            ).values_list("environment_id", flat=True)
        )
        for environment in chosen:
            if environment.id not in keyed:
                raise AppAccessError(
                    f"The environment '{environment.name}' has no server-side key.",
                    code="sse_required",
                )
    return sorted(chosen, key=lambda environment: (environment.index, environment.name))


def check_app_connection(connection):
    """What an app Connection must still satisfy to be granted: an app of
    its organisation, and environments of that app.

    The environments returned include any pending deletion: restoring one
    gives it back to every grant."""

    app = connection.app
    if app is None or app.is_deleted or app.deleted_at is not None:
        raise AppAccessError("The app this Connection covers no longer exists.")
    if str(app.organisation_id) != str(connection.organisation_id):
        raise AppAccessError("The app belongs to another organisation.")
    covered = connection_environments(connection, include_pending_deletion=True)
    live = [environment for environment in covered if environment.deleted_at is None]
    if not live:
        raise AppAccessError("This Connection covers no environment.")
    pending = [
        environment for environment in covered if environment.deleted_at is not None
    ]
    return app, [
        *resolve_environments(app, [str(environment.id) for environment in live]),
        *pending,
    ]


def require_member_can_release(member, app, environments, classes):
    """A member may give an Agent only secrets they can reach themselves.

    That needs access to the app and every environment, and the ``Secrets`` permission per class.
    """

    if member is None:
        raise AppAccessError(
            "Only a member can give an Agent access to secrets.", code="forbidden"
        )
    if role_has_global_access(member.role):

        def permitted(name):
            return role_has_permission(member.role, name, "Secrets", True)

    else:
        # The same check decides which names the member sees, so these
        # messages name nothing they could not see.
        visibility = asset_visibility(member)
        if not visibility.can_see_app(app.id):
            raise AppAccessError(
                "You don't have access to this app.", code="forbidden"
            )
        for environment in environments:
            if environment.deleted_at is not None:
                if not user_can_access_environment(
                    member.user_id, environment.id, include_deleted=True
                ):
                    raise AppAccessError(
                        f"An environment this covers in '{app.name}' is scheduled "
                        "for deletion, and you don't have access to it. An Owner "
                        "or Admin can do this, or try again once it is deleted "
                        "or restored.",
                        code="forbidden",
                    )
            elif not visibility.can_see_environment(app.id, environment.id):
                raise AppAccessError(
                    "You don't have access to every environment this covers "
                    f"in '{app.name}'.",
                    code="forbidden",
                )

        def permitted(name):
            return user_has_permission(
                member.user, name, "Secrets", app.organisation, True, app=app
            )

    for name in ordered_classes({"read", *classes}):
        if not permitted(name):
            raise AppAccessError(
                f"You don't have permission to {name} secrets in '{app.name}', "
                "which this would let an Agent do.",
                code="forbidden",
            )


def environments_seen_by(member, app, environments):
    """Those of ``environments`` the member may see, as the Console lists them."""

    visibility = asset_visibility(member)
    return [
        environment
        for environment in environments
        if visibility.can_see_environment(app.id, environment.id)
    ]


def require_member_can_release_grant(member, connection, temporary_classes=()):
    """``require_member_can_release`` for granting an app Connection as its
    policy stands, plus any temporary allows the grant will carry."""

    app, environments = check_app_connection(connection)
    require_member_can_release(
        member,
        app,
        environments,
        released_classes(connection.policy, temporary_classes),
    )
    return app, environments


def set_connection_environments(connection, environments):
    """Make a Connection cover exactly these environments, and any it covers
    that are scheduled for deletion: restoring one gives it back."""

    wanted = {str(environment.id) for environment in environments}
    connection.app_environments.filter(environment__deleted_at__isnull=True).exclude(
        environment_id__in=wanted
    ).delete()
    have = set(
        str(value)
        for value in connection.app_environments.values_list(
            "environment_id", flat=True
        )
    )
    AgentConnectionEnvironment.objects.bulk_create(
        [
            AgentConnectionEnvironment(connection=connection, environment=environment)
            for environment in environments
            if str(environment.id) not in have
        ]
    )


def _sealed(value):
    limit = AgentEnvironmentKey._meta.get_field("wrapped_seed").max_length
    return (
        isinstance(value, str)
        and 0 < len(value) <= limit
        and validate_encrypted_string(value)
    )


def store_agent_environment_keys(connection, member, copies):
    """Store the environment key copies a member's browser made. Those for an
    app with server-side encryption are ignored: the server makes its own."""

    app = connection.app
    if app is None or app.sse_enabled or not copies:
        return
    covered = {
        str(environment.id): environment
        for environment in connection_environments(connection)
    }
    held = (
        set()
        if member is None
        else {
            str(value)
            for value in EnvironmentKey.objects.filter(
                user_id=member.id,
                environment_id__in=list(covered),
                deleted_at__isnull=True,
            ).values_list("environment_id", flat=True)
        }
    )
    named = [(str(agent.id), str(key.get("environment_id"))) for agent, key in copies]
    if len(named) != len(set(named)):
        raise AppAccessError(
            "An environment key is listed twice.", code="invalid_environment_key"
        )
    for agent, key in copies:
        environment = covered.get(str(key.get("environment_id")))
        if environment is None:
            raise AppAccessError(
                "An environment key is for an environment this Connection does "
                "not cover.",
                code="invalid_environment_key",
            )
        if str(environment.id) not in held:
            raise AppAccessError(
                "You can give an Agent the key of an environment only if you "
                "hold it yourself.",
                code="forbidden",
            )
        if key.get("identity_key") != environment.identity_key or not (
            _sealed(key.get("wrapped_seed")) and _sealed(key.get("wrapped_salt"))
        ):
            raise AppAccessError(
                f"The key supplied for '{environment.name}' is not valid.",
                code="invalid_environment_key",
            )
        AgentEnvironmentKey.objects.get_or_create(
            agent=agent,
            environment=environment,
            defaults={
                "identity_key": environment.identity_key,
                "wrapped_seed": key["wrapped_seed"],
                "wrapped_salt": key["wrapped_salt"],
                "created_by": member,
            },
        )


def _seal_server_copies(agent, environments, member=None):
    """Seal each environment's seed and salt to the Agent from the server's own
    copy, where the Agent holds none. Call inside a transaction."""

    # Locked as require locks them, so a prune running meanwhile is seen.
    held = {
        str(environment_id)
        for environment_id in AgentEnvironmentKey.objects.select_for_update()
        .filter(agent=agent, environment__in=environments)
        .order_by("id")
        .values_list("environment_id", flat=True)
    }
    for environment in environments:
        if str(environment.id) in held:
            continue
        try:
            wrapped_seed, wrapped_salt = server_wrap_env_key_for_member(
                environment, agent.identity_key
            )
        except ServerEnvironmentKey.DoesNotExist as exc:
            raise AppAccessError(
                f"The environment '{environment.name}' has no server-side key.",
                code="sse_required",
            ) from exc
        AgentEnvironmentKey.objects.get_or_create(
            agent=agent,
            environment=environment,
            defaults={
                "identity_key": environment.identity_key,
                "wrapped_seed": wrapped_seed,
                "wrapped_salt": wrapped_salt,
                "created_by": member,
            },
        )


def seal_server_copies_under_grants(agent, wanted, now=None):
    """Make an Agent's missing copies of server-side encrypted environments'
    keys. ``wanted`` maps grant ids to the environments each covers; a copy is
    made only under a grant still in force, which stays locked until commit so
    a revoke prunes after it. Returns the ids of those grants."""

    with transaction.atomic():
        # The Agent before its grants, as deleting it locks them.
        if not list(
            Agent.objects.select_for_update(no_key=True)
            .filter(id=agent.id, deleted_at__isnull=True)
            .values_list("id", flat=True)
        ):
            return set()
        live = {
            str(grant_id)
            for grant_id in AgentWorkflowGrant.objects.select_for_update(of=("self",))
            .active(now or timezone.now())
            .filter(id__in=list(wanted))
            .order_by("id")
            .values_list("id", flat=True)
        }
        environments = {
            str(environment.id): environment
            for grant_id, covered in wanted.items()
            if str(grant_id) in live
            for environment in covered
        }
        if environments:
            _seal_server_copies(
                agent, [environments[key] for key in sorted(environments)]
            )
    return live


def seal_server_environment_key(workflow, environment, now=None):
    """Give the Workflow's Agent a copy of a server-side encrypted
    environment's key under a grant in force. False if no grant covers it."""

    now = now or timezone.now()
    covering = {
        str(grant.id): [environment]
        for grant in _covering(app_grants(workflow, now), environment)
    }
    return bool(
        covering and seal_server_copies_under_grants(workflow.agent, covering, now)
    )


def require_agent_environment_keys(app, agents, environments, member=None):
    """Refuse unless each Agent holds a copy of each environment's key. For an
    app with server-side encryption the server makes the missing copies."""

    if app.sse_enabled:
        for agent in sorted(agents, key=lambda agent: str(agent.id)):
            _seal_server_copies(agent, environments, member)
        return
    held = {
        (str(agent_id), str(environment_id))
        for agent_id, environment_id in AgentEnvironmentKey.objects.select_for_update()
        .filter(agent__in=agents, environment__in=environments)
        .order_by("id")
        .values_list("agent_id", "environment_id")
    }
    missing = [
        environment
        for environment in environments
        if any((str(agent.id), str(environment.id)) not in held for agent in agents)
    ]
    if missing:
        names = ", ".join(f"'{environment.name}'" for environment in missing)
        raise AppAccessError(
            f"An Agent that would use this has no copy of the key of {names}, "
            "which it needs because this app is end-to-end encrypted.",
            code="environment_keys_required",
        )


def ensure_agent_environment_keys(connection, agent, member, keys):
    app = connection.app
    if app is None:
        return
    store_agent_environment_keys(
        connection, member, [(agent, key) for key in keys or ()]
    )
    require_agent_environment_keys(
        app, [agent], connection_environments(connection), member
    )


def change_connection_environments(connection, environments, added, member, keys):
    """Make a Connection cover these environments, with the key copies its Agents need."""

    workflow_ids = list(
        connection.workflow_grants.active()
        .filter(workflow__deleted_at__isnull=True)
        .values_list("workflow_id", flat=True)
    )
    prune_agent_environment_keys(workflow_ids)
    set_connection_environments(connection, environments)
    agents = {
        str(agent.id): agent
        for agent in Agent.objects.filter(
            workflows__in=workflow_ids, deleted_at__isnull=True
        ).distinct()
    }
    copies = []
    for key in keys or ():
        agent = agents.get(str(key.get("agent_id")))
        if agent is None:
            raise AppAccessError(
                "An environment key is for an Agent that does not hold this "
                "Connection.",
                code="invalid_environment_key",
            )
        copies.append((agent, key))
    store_agent_environment_keys(connection, member, copies)
    require_agent_environment_keys(
        connection.app, list(agents.values()), added, member
    )
    prune_agent_environment_keys(workflow_ids)


def prune_agent_environment_keys(workflow_ids=None, *, limit=None):
    """Remove the key copies no grant in force covers: those of the
    Workflows' Agents, or of every Agent when none are named. Call inside a
    transaction. Returns how many it removed, at most ``limit``."""

    covering = AgentWorkflowGrant.objects.active().filter(
        workflow__agent_id=OuterRef("agent_id"),
        workflow__deleted_at__isnull=True,
        connection__app_environments__environment_id=OuterRef("environment_id"),
    )
    uncovered = AgentEnvironmentKey.objects.filter(~Exists(covering))
    if workflow_ids is not None:
        uncovered = uncovered.filter(
            agent_id__in=AgentWorkflow.objects.filter(
                id__in=list(workflow_ids)
            ).values("agent_id")
        )
    # Locked, then checked again, so a grant relying on a copy is seen.
    stale = uncovered.select_for_update().order_by("id").values_list("id", flat=True)
    stale = list(stale[:limit] if limit else stale)
    if not stale:
        return 0
    removed, _ = uncovered.filter(id__in=stale).delete()
    return removed


def has_default_policy(stored_policy):
    """Whether a Connection's rules give each class the effect a new app
    Connection starts with, however they are written."""

    # A rule that repeats what the default already does changes no access.
    return all(
        class_effect(stored_policy, name) == class_effect(DEFAULT_POLICY, name)
        for name in APP_CLASSES
    )


def reusable_connection(organisation_id, app, environments, *, lock=False):
    """An active app Connection of the organisation with the same app,
    exactly these environments and the default rules, if there is one; locked
    with ``lock``. Approving app access reuses only such a Connection, so the
    Agent gets the access the reviewer saw."""

    connections = AgentConnection.objects.filter(
        organisation_id=organisation_id,
        service_type=APP_SERVICE_TYPE,
        app=app,
        deleted_at__isnull=True,
        state=AgentConnection.ACTIVE,
    ).order_by("created_at", "id")
    if lock:
        connections = connections.select_for_update(of=("self",))
    wanted = {str(environment.id) for environment in environments}
    for connection in connections:
        if not has_default_policy(connection.policy):
            continue
        have = {
            str(value)
            for value in connection.app_environments.values_list(
                "environment_id", flat=True
            )
        }
        if have == wanted:
            return connection
    return None


_NAME_LENGTH = 255


def connection_name(app, environments):
    """A name for a new app Connection, unique among the organisation's
    Connections: a number follows the name when it is taken."""

    names = ", ".join(environment.name for environment in environments)
    base = f"{app.name} secrets ({names})"
    taken = {
        name.lower()
        for name in AgentConnection.objects.filter(
            organisation_id=app.organisation_id,
            deleted_at__isnull=True,
            name__istartswith=base[: _NAME_LENGTH - 16],
        ).values_list("name", flat=True)
    }
    number = 1
    while True:
        suffix = "" if number == 1 else f" {number}"
        limit = _NAME_LENGTH - len(suffix)
        name = (base if len(base) <= limit else f"{base[: limit - 1]}…") + suffix
        if name.lower() not in taken:
            return name
        number += 1
