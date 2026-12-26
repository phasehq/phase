from __future__ import annotations

from dataclasses import asdict

from graphql import GraphQLError

from api.models import App, Environment, Organisation, RotatingSecret
from api.utils.access.permissions import (
    user_can_access_app,
    user_can_access_environment,
    user_has_permission,
)
from api.utils.syncing.auth import get_credentials
from backend.graphene.queries.syncing import get_readable_credential
from ee.integrations.secrets.providers.exceptions import (
    ProviderAuthError,
    ProviderError,
    ProviderNotRegisteredError,
)
from ee.integrations.secrets.rotation.providers import all_providers, get_provider
from ee.integrations.secrets.rotation.utils import (
    request_message,
    target_in_use,
    untracked_credentials,
    validate_provider_config,
)

from .types import (
    RotationCloneKeyMapEntry,
    RotationCloneSpecType,
    RotationExistingCredentialType,
    RotationProviderResourceType,
    RotationProviderType,
    serialize_provider,
)


def resolve_rotation_providers(self, info) -> list[RotationProviderType]:
    return [serialize_provider(p) for p in all_providers()]


def resolve_rotating_secrets(
    root,
    info,
    secret_id=None,
    app_id=None,
    env_id=None,
    path=None,
    org_id=None,
):
    user = info.context.user
    filters = {"deleted_at__isnull": True}

    if secret_id:
        filters["id"] = secret_id
    elif path is not None:
        filters["path"] = path

    org = None
    app = None
    if app_id:
        app = App.objects.get(id=app_id)
        org = app.organisation
    elif env_id:
        env = Environment.objects.get(id=env_id)
        app = env.app
        org = app.organisation
    elif org_id:
        org = Organisation.objects.get(id=org_id)
    else:
        raise GraphQLError(
            "You must provide an app ID, an environment ID, or an organisation ID"
        )

    if not user_has_permission(user, "read", "RotatingSecrets", org, True, app=app):
        return []

    if app_id and env_id:
        if not user_can_access_app(user.userId, app_id):
            raise GraphQLError("You don't have access to this app")
        if not user_can_access_environment(user.userId, env_id):
            raise GraphQLError("You don't have access to this environment")
        filters.update({"environment__app__id": app_id, "environment_id": env_id})
        return RotatingSecret.objects.filter(**filters)

    # When no specific env is given, we still have to gate per-env access —
    # app-level access alone would leak rotating-secret metadata from envs
    # the caller isn't provisioned for.
    if app_id:
        if not user_can_access_app(user.userId, app_id):
            raise GraphQLError("You don't have access to this app")
        filters.update({"environment__app__id": app_id})
        return [
            rs
            for rs in RotatingSecret.objects.filter(**filters)
            if user_can_access_environment(user.userId, rs.environment.id)
        ]

    if env_id:
        if not user_can_access_environment(user.userId, env_id):
            raise GraphQLError("You don't have access to this environment")
        filters.update({"environment_id": env_id})
        return RotatingSecret.objects.filter(**filters)

    if org_id:
        filters.update({"environment__app__organisation_id": org_id})
        return [
            rs
            for rs in RotatingSecret.objects.filter(**filters)
            if user_can_access_app(user.userId, rs.environment.app.id)
            and user_can_access_environment(user.userId, rs.environment.id)
        ]


def _require_create(user, environment_id, organisation) -> None:
    """The checks for creating a rotating secret in the environment."""
    env = (
        Environment.objects.select_related("app")
        .filter(id=environment_id, app__organisation=organisation)
        .first()
    )
    if (
        env is None
        or not user_has_permission(
            user, "create", "RotatingSecrets", organisation, True, app=env.app
        )
        or not user_can_access_environment(user.userId, env.id)
    ):
        raise GraphQLError(
            "You don't have permission to create rotating secrets in this environment"
        )


def resolve_rotation_provider_import_template(
    root,
    info,
    provider_id: str,
    authentication_id: str,
    environment_id: str,
    template_ref: str,
):
    """Fetch a provider template's config as JSON for the rotating-secret create flow."""
    user = info.context.user
    try:
        provider_cls = get_provider(provider_id)
    except ProviderNotRegisteredError as e:
        raise GraphQLError(str(e))

    authentication = get_readable_credential(
        info,
        authentication_id,
        provider_cls.accepted_credential_providers(),
        provider_cls.name,
    )

    _require_create(user, environment_id, authentication.organisation)

    importer = getattr(provider_cls, "import_config_from_template", None)
    if importer is None:
        raise GraphQLError(
            f"Provider '{provider_id}' does not support template import"
        )

    root_creds = get_credentials(authentication.id)
    try:
        config = importer(root_creds, template_ref)
    except ProviderError as e:
        raise GraphQLError(request_message(e))

    if config is None:
        raise GraphQLError(
            f"Provider '{provider_id}' returned no importable config for that template"
        )
    return config


def resolve_rotation_provider_resources(
    root,
    info,
    provider_id: str,
    authentication_id: str,
    environment_id: str,
    resource_type: str,
    config=None,
):
    """List a provider's options for a config field, e.g. projects or users."""
    user = info.context.user
    try:
        provider_cls = get_provider(provider_id)
    except ProviderNotRegisteredError as e:
        raise GraphQLError(str(e))

    fields = [f for f in provider_cls.config_schema if f.resource_type == resource_type]
    if not resource_type or not fields:
        raise GraphQLError(
            f"Provider '{provider_id}' has no '{resource_type}' resources"
        )

    authentication = get_readable_credential(
        info,
        authentication_id,
        provider_cls.accepted_credential_providers(),
        provider_cls.name,
    )

    _require_create(user, environment_id, authentication.organisation)

    # Only pass the config fields the picker declares it depends on.
    dependencies = {dep for f in fields for dep in f.depends_on}
    scoped_config = {
        k: v
        for k, v in (config if isinstance(config, dict) else {}).items()
        if k in dependencies
    }

    root_creds = get_credentials(authentication.id)
    try:
        resources = provider_cls.list_resources(
            root_creds, resource_type, scoped_config
        )
    except ProviderError as e:
        raise GraphQLError(request_message(e))

    return [
        RotationProviderResourceType(
            id=r.id, name=r.name or r.id, description=r.description or ""
        )
        for r in resources
    ]


def resolve_rotation_existing_credentials(
    root,
    info,
    provider_id: str | None = None,
    authentication_id: str | None = None,
    config=None,
    rotating_secret_id: str | None = None,
    environment_id: str | None = None,
):
    """What Phase doesn't track on the user a rotating secret rotates, or
    would rotate with this config. It takes room Phase needs."""
    user = info.context.user
    if rotating_secret_id:
        rs = (
            RotatingSecret.objects.select_related("environment__app__organisation")
            .filter(id=rotating_secret_id, deleted_at__isnull=True)
            .first()
        )
        if (
            rs is None
            or environment_id not in (None, rs.environment_id)
            or not user_has_permission(
                user,
                "update",
                "RotatingSecrets",
                rs.environment.app.organisation,
                True,
                app=rs.environment.app,
            )
            or not user_can_access_environment(user.userId, rs.environment.id)
        ):
            raise GraphQLError("You don't have permission to manage this rotating secret")
        if not rs.authentication_id:
            return []
        org = rs.environment.app.organisation
        provider_id, authentication_id, config = rs.provider, rs.authentication_id, rs.config
    else:
        try:
            provider_cls = get_provider(provider_id)
        except ProviderNotRegisteredError as e:
            raise GraphQLError(str(e))
        authentication = get_readable_credential(
            info,
            authentication_id,
            provider_cls.accepted_credential_providers(),
            provider_cls.name,
        )
        org = authentication.organisation
        _require_create(user, environment_id, org)
        try:
            validate_provider_config(provider_id, config or {})
        except ProviderError as e:
            raise GraphQLError(e.user_message)

    try:
        # Creating it reports this.
        if not rotating_secret_id and target_in_use(
            org, get_credentials(authentication_id), provider_id, config
        ):
            return []
        existing = untracked_credentials(
            org, authentication_id, provider_id, config, caller_id=rotating_secret_id or ""
        )
    except ProviderAuthError:
        # The role may not list keys, and rotating works without it.
        return []
    except ProviderError as e:
        raise GraphQLError(request_message(e))
    return [RotationExistingCredentialType(**asdict(c)) for c in existing]


def resolve_rotation_clone_spec(root, info, source_rotating_secret_id: str):
    """Return prefill spec for cloning a rotating secret into another env.

    Includes the source env's plaintext key names (decrypted server-side
    via the SSE env keypair) so the target dialog can seed its key_map
    without round-tripping through the source env's keyring on the client.
    No provider credential values are returned — only the config + auth ID.
    """
    from api.utils.crypto import decrypt_asymmetric
    from api.utils.secrets import get_environment_keys

    user = info.context.user
    try:
        rs = RotatingSecret.objects.select_related(
            "environment__app__organisation", "authentication"
        ).get(id=source_rotating_secret_id, deleted_at__isnull=True)
    except RotatingSecret.DoesNotExist:
        raise GraphQLError("Rotating secret not found")

    org = rs.environment.app.organisation
    if not user_has_permission(
        user, "read", "RotatingSecrets", org, True, app=rs.environment.app
    ):
        raise GraphQLError("You don't have permission to read this rotating secret")
    if not user_can_access_environment(user.userId, rs.environment.id):
        raise GraphQLError("You don't have access to the source environment")

    env_pubkey, env_privkey = get_environment_keys(rs.environment.id)
    key_map: list[RotationCloneKeyMapEntry] = []
    for entry in rs.key_map or []:
        if not isinstance(entry, dict):
            continue
        encrypted = entry.get("key_name") or entry.get("key")
        if not encrypted:
            continue
        try:
            plaintext = decrypt_asymmetric(encrypted, env_privkey, env_pubkey)
        except Exception:
            continue
        key_map.append(RotationCloneKeyMapEntry(id=entry.get("id"), key_name=plaintext))

    try:
        target_fields = get_provider(rs.provider).target_fields
    except ProviderError:
        target_fields = ()

    return RotationCloneSpecType(
        provider=rs.provider,
        authentication_id=str(rs.authentication_id) if rs.authentication_id else None,
        authentication_name=rs.authentication.name if rs.authentication_id else None,
        # The copy picks its own user: two rotating secrets can't share one.
        config={k: v for k, v in (rs.config or {}).items() if k not in target_fields},
        key_map=key_map,
        name=rs.name,
        description=rs.description or "",
        rotation_interval_seconds=int(rs.rotation_interval.total_seconds()),
        revocation_delay_seconds=int(rs.revocation_delay.total_seconds()),
        source_environment_id=str(rs.environment.id),
        source_environment_name=rs.environment.name,
    )
