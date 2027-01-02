import hmac
import json
import re
from copy import deepcopy
from inspect import Parameter, signature
from uuid import uuid4

from api.tasks.syncing import cancel_sync_tasks, trigger_sync_tasks
from api.utils.crypto import decrypt_asymmetric, encrypt_asymmetric, get_server_keypair
from api.utils.safe_requests import describe_error
from api.utils.secrets import normalize_path_string
from api.utils.syncing.aws.auth import (
    AWSExternalIdError,
    ROLE_ARN_PATTERN,
    generate_external_id,
    open_external_id,
    phase_principal_arn,
    role_arn_outside_assume_role,
    seal_external_id,
    verify_aws_role,
)
from api.utils.syncing.aws.parameter_store import (
    validate_kms_key_id as validate_aws_kms_key_id,
    validate_parameter_path,
    validate_region as validate_aws_region,
)
from api.utils.syncing.azure.key_vault import validate_vault_uri
from api.utils.syncing.netlify.main import (
    NetlifyError,
    get_netlify_site,
    validate_netlify_context,
    validate_netlify_id,
)
from api.utils.syncing.gcp.auth import (
    ISSUER_PATTERN,
    KEY_ID_PATTERN,
    GCPAuthError,
    exchange_token,
    generate_workload_identity_key,
    normalize_workload_identity_provider,
    open_workload_identity,
    public_jwks,
    seal_workload_identity,
    workload_identity_subject,
)
from api.utils.syncing.gcp.secret_manager import (
    validate_kms_key_name,
    validate_location,
    validate_prefix,
    validate_project_id,
    validate_secret_id,
)

from api.utils.syncing.coolify.main import COOLIFY_UUID_PATTERN
from api.utils.syncing.gitlab.main import (
    forget_gitlab_resource_id,
    get_gitlab_host,
    get_sync_gitlab_host,
    gitlab_sync_conflict,
    normalize_environment_scope,
)
from api.utils.syncing.render.main import RenderResourceType
import graphene
from django.core.exceptions import ValidationError
from django.db import transaction
from graphene.types.argument import to_arguments
from graphene.types.generic import GenericScalar
from graphene.utils.str_converters import to_camel_case
from graphql import GraphQLError, GraphQLList, GraphQLNonNull, coerce_input_value
from api.utils.reference_access import ReferenceGuard, UnreadableReference
from api.utils.agent_credentials import (
    CredentialResolutionError,
    credential_sets_endpoint,
    resolve_encrypted_connection_config,
)
from api.utils.access.permissions import (
    user_can_access_app,
    user_can_access_environment,
    user_can_create_credential,
    user_has_credential_permission,
    user_has_permission,
    user_is_org_member,
)
from api.utils.agent_access import end_allows_on_moved_hosts
from api.utils.agent_runtime import connection_workflow_ids, move_config_generation
from api.utils.audit_logging import log_audit_event, get_actor_info_from_graphql
from api.utils.rest import get_resolver_request_meta
from backend.graphene.queries.syncing import require_credential_network_access
from backend.graphene.types import AppType, EnvironmentSyncType, ProviderCredentialsType
from .environment import EnvironmentKeyInput
from api.models import (
    AgentConnection,
    App,
    AuditEvent,
    Environment,
    EnvironmentSync,
    Organisation,
    OrganisationMember,
    ProviderCredentials,
    Secret,
    ServerEnvironmentKey,
)
from api.services import Providers, ServiceConfig
from api.utils.agent_config import ConfigRegistryError, get_config_registry
from api.utils.syncing.auth import (
    decrypt_credential_values,
    get_sealed_credential_keys,
)


class RailwayResourceInput(graphene.InputObjectType):
    id = graphene.ID(required=True)
    name = graphene.String(required=True)


class InitEnvSync(graphene.Mutation):
    class Arguments:
        app_id = graphene.ID()
        env_keys = graphene.List(EnvironmentKeyInput)

    app = graphene.Field(AppType)

    @classmethod
    def mutate(cls, root, info, app_id, env_keys):
        user = info.context.user
        app = App.objects.get(id=app_id)

        if not user_can_access_app(user.userId, app.id):
            raise GraphQLError("You don't have access to this app")

        if not user_has_permission(
            user, "update", "EncryptionMode", app.organisation, True, app=app
        ):
            raise GraphQLError(
                "You don't have permission to change the encryption mode of this App"
            )

        app_environments = {
            str(env.id): env for env in Environment.objects.filter(app=app)
        }
        if not app_environments:
            raise GraphQLError("This App has no environments")

        # One restored after this would have no server key.
        if Environment.all_objects.filter(app=app, deleted_at__isnull=False).exists():
            raise GraphQLError(
                "This App has an environment that is scheduled for deletion. "
                "Restore it, delete it now, or wait until it has been deleted, to "
                "enable SSE."
            )

        for env in app_environments.values():
            if not user_can_access_environment(user.userId, env.id):
                raise GraphQLError(
                    "You cannot enable SSE as you don't have access to all environments in this App"
                )

        env_keys = list(env_keys or [])
        requested_env_ids = [str(key.env_id) for key in env_keys]
        if len(requested_env_ids) != len(set(requested_env_ids)):
            raise GraphQLError("Duplicate environment IDs are not allowed")
        if not set(requested_env_ids) <= set(app_environments):
            raise GraphQLError("Some environment IDs do not belong to this app")
        if set(requested_env_ids) != set(app_environments):
            raise GraphQLError(
                "Server keys must be supplied for every environment of this App"
            )

        with transaction.atomic():
            was_enabled = app.sse_enabled
            app.sse_enabled = True
            app.save()

            for key in env_keys:
                environment = app_environments[str(key.env_id)]
                # filter().first() instead of update_or_create: legacy dupes
                # from the old unconditional create() would trip
                # MultipleObjectsReturned.
                server_key = ServerEnvironmentKey.objects.filter(
                    environment=environment
                ).first()
                if server_key is None:
                    server_key = ServerEnvironmentKey(environment=environment)
                server_key.wrapped_seed = key.wrapped_seed
                server_key.wrapped_salt = key.wrapped_salt
                server_key.identity_key = key.identity_key
                server_key.deleted_at = None
                server_key.save()

            # From now on the server can read what the secrets refer to
            try:
                ReferenceGuard(user).check_app(app)
            except UnreadableReference as refusal:
                raise GraphQLError(refusal.message) from refusal

        # Only audit the actual transition, not idempotent re-enables.
        if not was_enabled:
            actor_type, actor_id, actor_metadata = get_actor_info_from_graphql(
                info, organisation=app.organisation
            )
            ip_address, user_agent = get_resolver_request_meta(info.context)
            log_audit_event(
                organisation=app.organisation,
                event_type="U",
                resource_type="app",
                resource_id=app.id,
                actor_type=actor_type,
                actor_id=actor_id,
                actor_metadata=actor_metadata,
                resource_metadata={"name": app.name},
                old_values={"sse_enabled": False},
                new_values={"sse_enabled": True},
                description=f"Enabled server-side encryption on app '{app.name}'",
                ip_address=ip_address,
                user_agent=user_agent,
            )

        return InitEnvSync(app=app)


def check_gitlab_host_change(syncs, gitlab_host, user):
    """
    Raise if moving these GitLab syncs to the GitLab instance at gitlab_host, by
    changing their credentials, would make one of them conflict with another sync
    (see gitlab_sync_conflict). Syncs that stay on the same instance, e.g. to use a new token, aren't
    checked, and neither are the moved syncs against each other: they stay together.
    """

    moved_sync_ids = [sync.id for sync in syncs]
    for sync in syncs:
        if get_sync_gitlab_host(sync) == gitlab_host:
            continue

        other_syncs = (
            EnvironmentSync.objects.filter(
                environment__app__organisation=sync.environment.app.organisation,
                service=sync.service,
                deleted_at=None,
            )
            .exclude(id__in=moved_sync_ids)
            .select_related("authentication", "environment")
        )
        conflict = gitlab_sync_conflict(
            sync.options, gitlab_host, sync.environment.app_id, other_syncs
        )
        if conflict:
            # Only name syncs of Apps the member can access
            if not user_can_access_app(user.userId, sync.environment.app_id):
                raise GraphQLError(
                    "These credentials are for another GitLab instance, where a sync "
                    "that uses them would conflict with another sync."
                )
            raise GraphQLError(
                f"These credentials are for another GitLab instance, where the sync of "
                f"{sync.environment.app.name} ({sync.environment.name}) to "
                f"{sync.options.get('resource_path')} would conflict with another "
                f"sync. {conflict}"
            )


def validate_credential_values(provider_id, credentials, organisation_id=None):
    """Server-side validation of provider-specific credential fields.

    The Datadog site composes into intake/API URLs (an SSRF surface) and a
    bad value only surfaces at ship time — enforce the allowlist here, not
    just in the console picker. Values arrive encrypted with the server
    public key, so validation decrypts the field it checks.

    For PostgreSQL it returns the Agent Connection config the credential
    implies (host, port, database).
    """
    if provider_id != Providers.AWS_ASSUME_ROLE["id"] and {
        "role_arn",
        "external_id",
        "sealed_external_id",
    } & set(credentials or {}):
        raise GraphQLError(
            "Only AWS Assume Role credentials can name a role or an External ID."
        )
    if provider_id == Providers.GCP["id"]:
        validate_gcp_credential_values(credentials, organisation_id)
        return
    if provider_id == "postgres":
        try:
            config = resolve_encrypted_connection_config("postgres", credentials)
            return get_config_registry().validate_service_config("postgres", config)
        except CredentialResolutionError as exc:
            raise GraphQLError(
                "PostgreSQL credential is incomplete or invalid"
            ) from exc
        except ConfigRegistryError as exc:
            raise GraphQLError(str(exc)) from exc
    if provider_id == Providers.GITLAB["id"]:
        _reject_gitlab_host_userinfo(credentials)
        return
    if provider_id != "datadog":
        return
    from api.services import DATADOG_SITES, normalize_datadog_site
    from api.utils.crypto import decrypt_asymmetric, get_server_keypair

    encrypted_site = (credentials or {}).get("site")
    if not encrypted_site:
        raise GraphQLError("A Datadog site is required")
    pk, sk = get_server_keypair()
    try:
        site = decrypt_asymmetric(encrypted_site, sk.hex(), pk.hex())
    except Exception:
        raise GraphQLError("Could not read the Datadog site value")
    if normalize_datadog_site(site) not in DATADOG_SITES:
        raise GraphQLError(
            "Unknown Datadog site. Choose one of the supported Datadog regions."
        )


def _reject_gitlab_host_userinfo(credentials):
    """Refuse a GitLab host that carries a username or password: the host is
    shown to everyone who can read the credential."""

    try:
        host = decrypt_credential_values(credentials, ["gitlab_host"]).get(
            "gitlab_host"
        )
    except Exception:
        raise GraphQLError("Could not read the GitLab host value")
    # Everything before the path, whichever way a URL parser would split it.
    host = re.sub(r"^[A-Za-z][A-Za-z0-9+.-]*://", "", (host or "").strip())
    authority = re.split(r"[/?#]", host, maxsplit=1)[0]
    if "@" in authority:
        raise GraphQLError(
            "The GitLab host must not include a username or password. Remove "
            "them from the host and save again."
        )


def validate_gcp_credential_values(credentials, organisation_id):
    """Check a Google Cloud credential, in its stored form, before it's saved
    or verified.

    Besides a well-formed provider name, the signing identity must hang
    together for this organisation: the subject names the org and key ID, and
    the stored JWKS is the private key's public half. Where the identity came
    from is settled before this: gcp_credentials_from_identity for a new
    credential, the stored one for an update. Returns the decrypted values.
    """
    credentials = credentials or {}
    fields = Providers.GCP["expected_credentials"]
    missing = [field for field in fields if not credentials.get(field)]
    if missing:
        raise GraphQLError(
            f"Missing Google Cloud credential fields: {', '.join(missing)}"
        )
    pk, sk = get_server_keypair()
    try:
        values = {
            field: decrypt_asymmetric(credentials[field], sk.hex(), pk.hex())
            for field in fields
        }
    except Exception:
        raise GraphQLError(
            "Could not read these Google Cloud credentials. Reload the page and try again."
        )
    try:
        normalize_workload_identity_provider(values["workload_identity_provider"])
    except ValueError as e:
        raise GraphQLError(str(e))
    # These values are rendered into setup scripts and sent to Google, so
    # only the exact shapes Phase mints are accepted.
    if not KEY_ID_PATTERN.fullmatch(values["key_id"]) or not ISSUER_PATTERN.fullmatch(
        values["issuer"]
    ):
        raise GraphQLError(
            "This Google Cloud identity wasn't created by Phase. Create a new credential."
        )
    if values["subject"] != workload_identity_subject(
        organisation_id, values["key_id"]
    ):
        raise GraphQLError(
            "This Google Cloud identity belongs to a different organisation. "
            "Create a new credential."
        )
    try:
        key_matches = public_jwks(
            values["private_key"], values["key_id"]
        ) == json.loads(values["jwks"])
    except (ValueError, TypeError, AttributeError):
        key_matches = False
    if not key_matches:
        raise GraphQLError(
            "This credential's signing key doesn't match its public key. "
            "Create a new credential."
        )
    return values


def gcp_credentials_from_identity(credentials, organisation_id):
    """The stored form of a new Google Cloud credential, from the identity
    package generateGcpWorkloadIdentityKey returned and the provider name.

    The package is the only way in for a signing identity, and the server
    seals its fields itself, so a credential can't hold a key made anywhere
    else, or made for another organisation.
    """
    credentials = credentials or {}
    try:
        identity = open_workload_identity(
            credentials.get("sealed_identity"), organisation_id
        )
    except GCPAuthError as e:
        raise GraphQLError(str(e))
    pk, _ = get_server_keypair()
    return {
        "workload_identity_provider": credentials.get("workload_identity_provider"),
        **{
            field: encrypt_asymmetric(value, pk.hex())
            for field, value in identity.items()
        },
    }


class GCPWorkloadIdentityKeyType(graphene.ObjectType):
    issuer = graphene.String()
    subject = graphene.String()
    key_id = graphene.String()
    # The JWKS the customer uploads to their Workload Identity provider.
    jwks = graphene.String()
    # The whole identity, private key included, in a package only this server
    # can open. Saving or verifying the credential hands it back.
    sealed_identity = graphene.String()


class GenerateGCPWorkloadIdentityKey(graphene.Mutation):
    """Mint the signing identity for a new Google Cloud credential.

    Nothing is stored here. The identity goes to the browser in a package only
    this server can open, and comes back with createProviderCredentials, so
    the private key is never readable there.
    """

    class Arguments:
        organisation_id = graphene.ID(required=True)

    key = graphene.Field(GCPWorkloadIdentityKeyType)

    @classmethod
    def mutate(cls, root, info, organisation_id):
        org = Organisation.objects.get(id=organisation_id)
        if not user_has_permission(
            info.context.user, "create", "IntegrationCredentials", org
        ):
            raise GraphQLError(
                "You don't have permission to create Integration Credentials"
            )

        try:
            identity = generate_workload_identity_key(org.id)
        except GCPAuthError as e:
            raise GraphQLError(str(e))

        jwks = json.dumps(identity["jwks"], indent=2)
        return GenerateGCPWorkloadIdentityKey(
            key=GCPWorkloadIdentityKeyType(
                issuer=identity["issuer"],
                subject=identity["subject"],
                key_id=identity["key_id"],
                jwks=jwks,
                sealed_identity=seal_workload_identity(
                    org.id, {**identity, "jwks": jwks}
                ),
            )
        )


class ValidateGCPWorkloadIdentity(graphene.Mutation):
    """Exchange a token with Google using credentials that aren't saved yet:
    the identity package and provider name createProviderCredentials takes.

    Google doesn't check an uploaded JWKS, so this is where a wrong key,
    issuer, subject or provider name first shows up.
    """

    class Arguments:
        organisation_id = graphene.ID(required=True)
        credentials = graphene.JSONString(required=True)

    valid = graphene.Boolean()
    error = graphene.String()

    @classmethod
    def mutate(cls, root, info, organisation_id, credentials):
        org = Organisation.objects.get(id=organisation_id)
        user = info.context.user
        if not (
            user_has_permission(user, "create", "IntegrationCredentials", org)
            or user_has_permission(user, "update", "IntegrationCredentials", org)
        ):
            raise GraphQLError(
                "You don't have permission to validate Integration Credentials"
            )

        try:
            decrypted = validate_gcp_credential_values(
                gcp_credentials_from_identity(credentials, org.id), org.id
            )
        except GraphQLError as e:
            return ValidateGCPWorkloadIdentity(valid=False, error=e.message)

        try:
            exchange_token(decrypted, interactive=True)
        except GCPAuthError as e:
            return ValidateGCPWorkloadIdentity(valid=False, error=str(e))
        return ValidateGCPWorkloadIdentity(valid=True, error=None)


def _credential_labels(keys):
    """Field names as the console labels them, e.g. VAULT SECRET ID."""
    return ", ".join(key.replace("_", " ").upper() for key in keys)


def _reject_undeclared_credential_keys(provider_id, credentials):
    """Readers branch on key presence (e.g. role_arn), so reject undeclared keys."""
    try:
        provider = Providers.get_provider_config(provider_id)
    except ValueError as exc:
        raise GraphQLError("Unsupported integration provider") from exc
    declared = set(provider["expected_credentials"] + provider["optional_credentials"])
    undeclared = sorted(set(credentials) - declared)
    if undeclared:
        raise GraphQLError(
            f"Unknown credential fields: {_credential_labels(undeclared)}"
        )


class AWSExternalIdType(graphene.ObjectType):
    external_id = graphene.String()
    sealed_external_id = graphene.String()
    principal_arn = graphene.String()


class GenerateAWSExternalId(graphene.Mutation):
    class Arguments:
        organisation_id = graphene.ID(required=True)

    external_id = graphene.Field(AWSExternalIdType)

    @classmethod
    def mutate(cls, root, info, organisation_id):
        org = Organisation.objects.get(id=organisation_id)
        user = info.context.user
        if not (
            user_has_permission(user, "create", "IntegrationCredentials", org)
            or user_has_permission(user, "update", "IntegrationCredentials", org)
        ):
            raise GraphQLError(
                "You don't have permission to create Integration Credentials"
            )
        external_id = generate_external_id()
        return GenerateAWSExternalId(
            external_id=AWSExternalIdType(
                external_id=external_id,
                sealed_external_id=seal_external_id(org.id, external_id),
                principal_arn=phase_principal_arn(),
            )
        )


def aws_assume_role_credentials(credentials, organisation_id, stored=None):
    """The stored form of an AWS assume-role credential."""
    credentials = credentials or {}
    pk, sk = get_server_keypair()

    def decrypt(value):
        return decrypt_asymmetric(value, sk.hex(), pk.hex()) if value else None

    role_arn = (decrypt(credentials.get("role_arn")) or "").strip()
    values = {"role_arn": encrypt_asymmetric(role_arn, pk.hex())} if role_arn else {}
    if credentials.get("region"):
        values["region"] = credentials["region"]
    region = decrypt(values.get("region"))

    stored_role_arn = (decrypt((stored or {}).get("role_arn")) or "").strip()
    role_changed = stored is None or role_arn != stored_role_arn

    package = credentials.get("sealed_external_id")
    if package and stored is not None and decrypt(stored.get("external_id")):
        raise GraphQLError("This credential's External ID can't be changed.")
    if package:
        try:
            external_id = open_external_id(package, organisation_id)
        except AWSExternalIdError as e:
            raise GraphQLError(str(e))
        values["external_id"] = encrypt_asymmetric(external_id, pk.hex())
    elif stored is None:
        raise GraphQLError(
            "Phase makes the External ID for a new AWS role. Start the setup again."
        )
    else:
        external_id = decrypt(stored.get("external_id"))
        if external_id:
            values["external_id"] = stored["external_id"]
        if not role_changed:
            return values
        if not external_id:
            raise GraphQLError(
                "Generate an External ID for this credential before you point it "
                "at another role."
            )

    if role_changed and not ROLE_ARN_PATTERN.match(role_arn):
        raise GraphQLError(
            "Enter a role ARN such as arn:aws:iam::123456789012:role/phase-integration."
        )

    result = verify_aws_role(role_arn, region, external_id)
    if not result.get("valid"):
        raise GraphQLError(result.get("message"))
    return values


class CreateProviderCredentials(graphene.Mutation):
    class Arguments:
        org_id = graphene.ID()
        provider = graphene.String()
        name = graphene.String()
        credentials = graphene.JSONString()
        purpose = graphene.String(required=False)

    credential = graphene.Field(ProviderCredentialsType)

    @classmethod
    def mutate(
        cls,
        root,
        info,
        org_id,
        provider,
        name,
        credentials,
        purpose=ProviderCredentials.INTEGRATION,
    ):

        org = Organisation.objects.get(id=org_id)

        if not user_can_create_credential(info.context.user, org, purpose):
            raise GraphQLError(
                "You don't have permission to create Integration Credentials"
            )

        name = (name or "").strip()
        if not name or len(name) > 64:
            raise GraphQLError("Credential name must be between 1 and 64 characters")
        if not isinstance(credentials, dict):
            raise GraphQLError("Credentials must be an object")
        if purpose not in dict(ProviderCredentials.PURPOSES):
            raise GraphQLError("Unknown credential purpose")

        if provider == Providers.GCP["id"]:
            credentials = gcp_credentials_from_identity(credentials, org.id)
        if provider == Providers.AWS_ASSUME_ROLE["id"]:
            credentials = aws_assume_role_credentials(credentials, org.id)
        _reject_undeclared_credential_keys(provider, credentials)
        validate_credential_values(provider, credentials, org.id)

        credential = ProviderCredentials.objects.create(
            organisation=org,
            name=name,
            provider=provider,
            credentials=credentials,
            purpose=purpose,
        )

        return CreateProviderCredentials(credential=credential)


class UpdateProviderCredentials(graphene.Mutation):
    class Arguments:
        credential_id = graphene.ID(required=True)
        expected_revision = graphene.String(required=True)
        name = graphene.String(required=True)
        credentials = graphene.JSONString(required=True)

    credential = graphene.Field(ProviderCredentialsType)

    @classmethod
    def mutate(
        cls, root, info, credential_id, expected_revision, name, credentials
    ):
        name = (name or "").strip()
        if not name or len(name) > 64:
            raise GraphQLError("Credential name must be between 1 and 64 characters")
        if not isinstance(credentials, dict):
            raise GraphQLError("Credentials must be an object")

        with transaction.atomic():
            try:
                credential = ProviderCredentials.objects.select_for_update().get(
                    id=credential_id, deleted_at__isnull=True
                )
            except ProviderCredentials.DoesNotExist as exc:
                raise GraphQLError("Integration Credential not found") from exc
            if not user_has_credential_permission(
                info.context.user, "update", credential
            ):
                raise GraphQLError(
                    "You don't have permission to update Integration Credentials"
                )
            require_credential_network_access(info, credential)
            if not hmac.compare_digest(
                str(credential.revision), str(expected_revision or "")
            ):
                raise GraphQLError(
                    "Integration Credential revision changed; refresh and try again"
                )

            if credential.provider == Providers.GCP["id"]:
                # Only the provider name can change. Phase made the signing
                # identity, so no request can set any part of it: this runs
                # before anything else looks at the submitted values.
                credentials = {
                    **credential.credentials,
                    "workload_identity_provider": (credentials or {}).get(
                        "workload_identity_provider"
                    ),
                }
            if credential.provider == Providers.AWS_ASSUME_ROLE["id"]:
                credentials = aws_assume_role_credentials(
                    credentials,
                    credential.organisation_id,
                    stored=credential.credentials,
                )
            _reject_undeclared_credential_keys(credential.provider, credentials)

            # An optional value left out keeps what is stored, so replacing only
            # the secret cannot move the endpoint. A blank one clears it.
            provider_config = Providers.get_provider_config(credential.provider)
            credentials = {
                **{
                    key: credential.credentials[key]
                    for key in provider_config["optional_credentials"]
                    if key in provider_config["non_sensitive_credentials"]
                    and key in credential.credentials
                },
                **credentials,
            }

            # Sealed values never reach the client, so omitting one keeps the
            # stored value. Moving an endpoint requires re-entering them, or an
            # editor could point a stored secret at a server they control.
            omitted = [
                key
                for key in provider_config["expected_credentials"]
                + provider_config["optional_credentials"]
                if key not in provider_config["non_sensitive_credentials"]
                and key in credential.credentials
                and key not in credentials
            ]
            kept = [
                key
                for key in get_sealed_credential_keys(credential)
                if key not in credentials
            ]
            if kept:
                endpoints = Providers.get_provider_config(credential.provider)[
                    "endpoint_credentials"
                ]
                stored_endpoints = decrypt_credential_values(
                    credential.credentials, endpoints
                )
                next_endpoints = decrypt_credential_values(credentials, endpoints)
                # The console sends a blank optional endpoint as ""
                moved_endpoints = [
                    key
                    for key in endpoints
                    if (stored_endpoints.get(key) or "")
                    != (next_endpoints.get(key) or "")
                ]
                if moved_endpoints:
                    raise GraphQLError(
                        f"Re-enter {_credential_labels(kept)} to change "
                        f"{_credential_labels(moved_endpoints)}"
                    )
            credentials = {
                **{key: credential.credentials[key] for key in omitted},
                **credentials,
            }

            connection_config = validate_credential_values(
                credential.provider, credentials, credential.organisation_id
            )

            if credential.provider == Providers.GITLAB["id"]:
                gitlab_syncs = EnvironmentSync.objects.filter(
                    authentication=credential,
                    service=ServiceConfig.GITLAB_CI["id"],
                    deleted_at=None,
                ).select_related("authentication", "environment__app")
                gitlab_host = get_gitlab_host(credentials)
                check_gitlab_host_change(gitlab_syncs, gitlab_host, info.context.user)
                for gitlab_sync in gitlab_syncs:
                    if get_sync_gitlab_host(gitlab_sync) != gitlab_host:
                        gitlab_sync.options = forget_gitlab_resource_id(
                            gitlab_sync.options
                        )
                        gitlab_sync.save(update_fields=["options"])

            bound_connections = list(
                credential.agent_connections.select_for_update(of=("self",)).filter(
                    deleted_at__isnull=True,
                )
            )
            if (
                connection_config is None
                and bound_connections
                and credential_sets_endpoint(credential.provider)
            ):
                # A GitHub or GitLab credential may name any endpoint a sync
                # accepts. Once an Agent Connection uses it, the endpoint has
                # to be one a Connection can take its hosts from. The service
                # of such a provider has the provider's own name.
                try:
                    connection_config = get_config_registry().validate_service_config(
                        credential.provider,
                        resolve_encrypted_connection_config(
                            credential.provider, credentials
                        ),
                    )
                except (CredentialResolutionError, ConfigRegistryError) as exc:
                    raise GraphQLError(
                        f"This credential is used by an Agent Connection. {exc}"
                    ) from exc
            # A Connection of a service whose hosts come from its credential
            # (PostgreSQL, GitHub, GitLab) copies them, so it moves with the
            # credential.
            moved = [
                connection
                for connection in bound_connections
                if connection_config is not None
                and connection.config != connection_config
            ]
            if moved:
                editor = OrganisationMember.objects.get(
                    organisation=credential.organisation,
                    user=info.context.user,
                    deleted_at__isnull=True,
                )

            credential.name = name
            credential.credentials = credentials
            credential.save()

            previous_configs = {}
            ended_allows = {}
            for connection in moved:
                previous_configs[connection.id] = deepcopy(connection.config or {})
                if (connection.config or {}).get("hosts") != connection_config.get(
                    "hosts"
                ):
                    connection.host_rules_version = str(uuid4())
                    connection.host_rules_approved_version = ""
                    connection.host_rules_approved_by = None
                    connection.host_rules_authored_by = editor
                elif (
                    connection_config.get("hosts")
                    and connection.host_rules_authored_by_id is None
                ):
                    # The author's account is gone; the editor keeps the hosts.
                    connection.host_rules_authored_by = editor
                connection.config = connection_config
                connection.updated_by = editor
                try:
                    connection.full_clean()
                except ValidationError as exc:
                    raise GraphQLError("; ".join(exc.messages)) from exc
                connection.save()
                ended_allows[connection.id] = end_allows_on_moved_hosts(
                    connection, previous_configs[connection.id]
                )

            # Every Workflow that uses the credential fetches it again,
            # whether or not its Connection moved.
            workflow_ids = connection_workflow_ids(
                item.id
                for item in bound_connections
                if item.state == AgentConnection.ACTIVE
            )
            # Event ingest locks a Workflow before its Connection.
            transaction.on_commit(lambda: move_config_generation(workflow_ids))

        if moved:
            actor_type, actor_id, actor_metadata = get_actor_info_from_graphql(
                info, organisation=credential.organisation
            )
            ip_address, user_agent = get_resolver_request_meta(info.context)
            for connection in moved:
                log_audit_event(
                    organisation=credential.organisation,
                    event_type=AuditEvent.UPDATE,
                    resource_type=AuditEvent.AGENT_CONNECTION,
                    resource_id=str(connection.id),
                    actor_type=actor_type,
                    actor_id=actor_id,
                    actor_metadata=actor_metadata,
                    resource_metadata={
                        "service_type": connection.service_type,
                        "credential_id": str(credential.id),
                        **ended_allows[connection.id],
                    },
                    old_values={"config": previous_configs[connection.id]},
                    new_values={"config": connection.config},
                    description=(
                        f"Moved Agent Connection '{connection.name}' with its "
                        f"credential '{credential.name}'"
                    ),
                    ip_address=ip_address,
                    user_agent=user_agent,
                )

        return UpdateProviderCredentials(credential=credential)


class DeleteProviderCredentials(graphene.Mutation):
    class Arguments:
        credential_id = graphene.ID()

    ok = graphene.Boolean()

    @classmethod
    def mutate(cls, root, info, credential_id):
        with transaction.atomic():
            try:
                credential = ProviderCredentials.objects.select_for_update().get(
                    id=credential_id, deleted_at=None
                )
            except ProviderCredentials.DoesNotExist as exc:
                raise GraphQLError("Integration Credential not found") from exc

            if not user_has_credential_permission(
                info.context.user, "delete", credential
            ):
                raise GraphQLError(
                    "You don't have permission to delete Integration Credentials"
                )
            require_credential_network_access(info, credential)

            if credential.agent_connections.filter(deleted_at=None).exists():
                raise GraphQLError(
                    "This credential is used by an Agent Connection and cannot be deleted"
                )

            credential.delete()

        return DeleteProviderCredentials(ok=True)


# What every sync is set up with. The rest of a create mutation's arguments are
# the service's options.
SYNC_TARGET_ARGUMENTS = ("env_id", "path", "credential_id")


def _input_type(schema, graphene_type):
    """The schema's input type for the type of a graphene argument."""
    if isinstance(graphene_type, graphene.NonNull):
        return GraphQLNonNull(_input_type(schema, graphene_type.of_type))
    if isinstance(graphene_type, graphene.List):
        return GraphQLList(_input_type(schema, graphene_type.of_type))
    return schema.get_type(graphene_type._meta.name)


def _check_synced_references(user, environment, path):
    try:
        ReferenceGuard(user).check_sync(environment, path)
    except UnreadableReference as refusal:
        raise GraphQLError(refusal.message) from refusal


class SyncMutation(graphene.Mutation):
    """
    Creates a sync to one service. A subclass takes the service's options as
    arguments after env_id, path and credential_id, and says how they're stored
    and what they must not clash with. UpdateSync edits a sync with the same
    arguments.
    """

    class Meta:
        abstract = True

    service = None
    # The error when another sync has the same options
    conflict_message = None

    sync = graphene.Field(EnvironmentSyncType)

    @staticmethod
    def build_options(**arguments):
        """Check the service's arguments, and return the options to store."""
        raise NotImplementedError

    @classmethod
    def check_credential(cls, credential):
        """Raise if a sync to the service can't use these credentials."""

    @classmethod
    def look_up_options(cls, user, credential, options):
        """The options with what only the service can say, asked with the credentials."""
        return options

    @classmethod
    def other_syncs(cls, env, exclude_sync_id=None, org_wide=False, **filters):
        """The service's other syncs in env's App, or in its organisation."""
        if org_wide:
            scope = {"environment__app__organisation": env.app.organisation}
        else:
            scope = {"environment__app_id": env.app.id}
        syncs = EnvironmentSync.objects.filter(
            service=cls.service, deleted_at=None, **scope, **filters
        )
        if exclude_sync_id:
            syncs = syncs.exclude(id=exclude_sync_id)
        return syncs

    @classmethod
    def find_conflict(cls, env, credential, options, exclude_sync_id=None):
        """Why a sync with these options can't join the service's others, or None."""
        for other_sync in cls.other_syncs(env, exclude_sync_id):
            if other_sync.options == options:
                return cls.conflict_message
        return None

    @classmethod
    def arguments_from_options(cls, schema, options):
        """
        The service's arguments in options, keyed by their GraphQL names, checked
        and converted as they would be in a create request.
        """
        if not isinstance(options, dict):
            raise GraphQLError("Sync options must be an object.")

        arguments = {
            to_camel_case(name): (name, argument)
            for name, argument in to_arguments(cls._meta.arguments).items()
            if name not in SYNC_TARGET_ARGUMENTS
        }
        values = {}
        for key, value in options.items():
            if key not in arguments:
                raise GraphQLError(f"Unknown sync option: {key}")
            name, argument = arguments[key]
            values[name] = coerce_input_value(
                value, _input_type(schema, argument.type)
            )

        missing = [
            to_camel_case(name)
            for name, parameter in signature(cls.build_options).parameters.items()
            if parameter.default is Parameter.empty and name not in values
        ]
        if missing:
            raise GraphQLError(f"Missing sync options: {', '.join(missing)}")

        return values

    @classmethod
    def mutate(cls, root, info, env_id, path, credential_id, **arguments):
        options = cls.build_options(**arguments)

        env = Environment.objects.get(id=env_id)

        authentication = ProviderCredentials.integrations.get(id=credential_id)
        if authentication.organisation != env.app.organisation:
            raise GraphQLError(
                "The credential provided does not belong to this organization."
            )
        cls.check_credential(authentication)

        if not env.app.sse_enabled:
            raise GraphQLError("Syncing is not enabled for this environment!")

        if not user_can_access_app(info.context.user.userId, env.app.id):
            raise GraphQLError("You don't have access to this app")

        if not user_can_access_environment(info.context.user.userId, env.id):
            raise GraphQLError("You don't have access to this environment")

        if not user_has_permission(
            info.context.user,
            "create",
            "Integrations",
            env.app.organisation,
            True,
            app=env.app,
        ):
            raise GraphQLError("You don't have permission to create Integrations")

        path = normalize_path_string(path)
        _check_synced_references(info.context.user, env, path)

        options = cls.look_up_options(info.context.user, authentication, options)

        conflict = cls.find_conflict(env, authentication, options)
        if conflict:
            raise GraphQLError(conflict)

        sync = EnvironmentSync.objects.create(
            environment=env,
            path=path,
            service=cls.service,
            options=options,
            authentication_id=credential_id,
        )

        trigger_sync_tasks(sync)

        return cls(sync=sync)


class CreateCloudflarePagesSync(SyncMutation):
    service = "cloudflare_pages"
    conflict_message = "A sync already exists for this Cloudflare Pages deployment!"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        project_name = graphene.String()
        deployment_id = graphene.ID()
        project_env = graphene.String()

    @staticmethod
    def build_options(project_name, deployment_id, project_env):
        return {
            "project_name": project_name,
            "deployment_id": deployment_id,
            "environment": project_env,
        }


class CreateAWSSecretsManagerSync(SyncMutation):
    service = "aws_secrets_manager"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        secret_name = graphene.String()
        kms_id = graphene.String(required=False)

    @staticmethod
    def build_options(secret_name, kms_id=None):
        options = {"secret_name": secret_name}
        if kms_id:
            options["kms_id"] = kms_id
        return options

    @classmethod
    def find_conflict(cls, env, credential, options, exclude_sync_id=None):
        # The secret's account and region come from the credentials
        for other_sync in cls.other_syncs(
            env, exclude_sync_id, authentication_id=credential.id
        ):
            if other_sync.options == options:
                return "This app is already synced with this AWS Secret!"
        return None


class CreateAWSParameterStoreSync(SyncMutation):
    service = ServiceConfig.AWS_PARAMETER_STORE["id"]

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        region = graphene.String()
        parameter_path = graphene.String()
        kms_key_id = graphene.String(required=False)
        config_as_string = graphene.Boolean(required=False)

    @staticmethod
    def build_options(region, parameter_path, kms_key_id=None, config_as_string=False):
        try:
            region = validate_aws_region(region)
            parameter_path = validate_parameter_path(parameter_path)
            kms_key_id = validate_aws_kms_key_id(kms_key_id, region)
        except ValueError as e:
            raise GraphQLError(str(e))

        options = {
            "region": region,
            "parameter_path": parameter_path,
            "config_as_string": bool(config_as_string),
        }
        if kms_key_id:
            options["kms_key_id"] = kms_key_id
        return options

    @classmethod
    def check_credential(cls, credential):
        if credential.provider not in (
            Providers.AWS["id"],
            Providers.AWS_ASSUME_ROLE["id"],
        ) or role_arn_outside_assume_role(credential):
            raise GraphQLError(
                "These credentials can't be used with AWS Parameter Store."
            )

    @classmethod
    def find_conflict(cls, env, credential, options, exclude_sync_id=None):
        for other_sync in cls.other_syncs(
            env, exclude_sync_id, org_wide=True, authentication_id=credential.id
        ):
            if (
                other_sync.options.get("region") == options["region"]
                and other_sync.options.get("parameter_path")
                == options["parameter_path"]
            ):
                return "Another sync already writes to this parameter path in this region."
        return None


class CreateGitHubActionsSync(SyncMutation):
    service = "github_actions"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        repo_name = graphene.String(required=False)
        owner = graphene.String()
        environment_name = graphene.String(required=False)
        org_sync = graphene.Boolean(required=False)
        repo_visibility = graphene.String(required=False)

    @staticmethod
    def build_options(
        repo_name=None,
        owner=None,
        environment_name=None,
        org_sync=False,
        repo_visibility="all",
    ):
        if org_sync:
            return {
                "org": owner,
                "org_sync": True,
                "visibility": repo_visibility or "all",
            }
        if not repo_name:
            raise GraphQLError("Repository name is required for repository syncs")
        options = {"repo_name": repo_name, "owner": owner}
        if environment_name:
            options["environment_name"] = environment_name
        return options

    @classmethod
    def find_conflict(cls, env, credential, options, exclude_sync_id=None):
        for other_sync in cls.other_syncs(env, exclude_sync_id):
            if options.get("org_sync"):
                # Block duplicate org syncs to the same org regardless of visibility
                if other_sync.options.get("org_sync") and (
                    other_sync.options.get("org") == options["org"]
                ):
                    return "A sync already exists for this GitHub organization!"
            # Repo syncs must match all options to be considered duplicate
            elif other_sync.options == options:
                return "A sync already exists for this GitHub repo!"
        return None


class CreateGitHubDependabotSync(SyncMutation):
    service = "github_dependabot"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        repo_name = graphene.String(required=False)
        owner = graphene.String()
        org_sync = graphene.Boolean(required=False)
        repo_visibility = graphene.String(required=False)

    @staticmethod
    def build_options(repo_name=None, owner=None, org_sync=False, repo_visibility="all"):
        if not owner:
            raise GraphQLError("Owner is required for GitHub Dependabot syncs")
        if org_sync:
            return {
                "org": owner,
                "org_sync": True,
                "visibility": repo_visibility or "all",
            }
        if not repo_name:
            raise GraphQLError("Repository name is required for repository syncs")
        return {"repo_name": repo_name, "owner": owner}

    @classmethod
    def find_conflict(cls, env, credential, options, exclude_sync_id=None):
        for other_sync in cls.other_syncs(env, exclude_sync_id):
            if options.get("org_sync"):
                if (
                    other_sync.options.get("org_sync")
                    and other_sync.options.get("org") == options["org"]
                    and other_sync.options.get("visibility", "all")
                    == options.get("visibility", "all")
                ):
                    return "A sync already exists for this GitHub organization!"
            elif other_sync.options == options:
                return "A sync already exists for this GitHub repo!"
        return None


class CreateVaultSync(SyncMutation):
    service = "hashicorp_vault"
    conflict_message = "A sync already exists for this Vault path!"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        engine = graphene.String()
        vault_path = graphene.String()

    @staticmethod
    def build_options(engine, vault_path):
        return {"engine": engine, "path": vault_path}


class CreateNomadSync(SyncMutation):
    service = "hashicorp_nomad"
    conflict_message = "A sync already exists for this Nomad path!"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        nomad_path = graphene.String()
        nomad_namespace = graphene.String()

    @staticmethod
    def build_options(nomad_path, nomad_namespace):
        return {"path": nomad_path, "namespace": nomad_namespace}


class CreateGitLabCISync(SyncMutation):
    service = "gitlab_ci"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        resource_path = graphene.String()
        resource_id = graphene.String()
        is_group = graphene.Boolean()
        masked = graphene.Boolean()
        protected = graphene.Boolean()
        environment_scope = graphene.String(required=False)

    @staticmethod
    def build_options(
        resource_path,
        resource_id,
        is_group,
        masked,
        protected,
        environment_scope=None,
    ):
        try:
            environment_scope = normalize_environment_scope(environment_scope)
        except ValueError as ex:
            raise GraphQLError(str(ex))

        return {
            "resource_path": resource_path,
            "resource_id": resource_id,
            "is_group": is_group,
            "masked": masked,
            "protected": protected,
            "environment_scope": environment_scope,
        }

    @classmethod
    def find_conflict(cls, env, credential, options, exclude_sync_id=None):
        other_syncs = cls.other_syncs(env, exclude_sync_id, org_wide=True)
        if not other_syncs:
            return None
        return gitlab_sync_conflict(
            options,
            get_gitlab_host(credential.credentials),
            env.app.id,
            other_syncs,
        )


class CreateRailwaySync(SyncMutation):
    service = "railway"
    conflict_message = "A sync already exists for this Railway environment!"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        railway_project = graphene.Argument(RailwayResourceInput)
        railway_environment = graphene.Argument(RailwayResourceInput)
        railway_service = graphene.Argument(RailwayResourceInput, required=False)

    @staticmethod
    def build_options(railway_project, railway_environment, railway_service=None):
        options = {
            "project": {"id": railway_project.id, "name": railway_project.name},
            "environment": {
                "id": railway_environment.id,
                "name": railway_environment.name,
            },
        }

        if railway_service:
            options["service"] = {
                "id": railway_service.id,
                "name": railway_service.name,
            }

        return options


class CreateSupabaseSync(SyncMutation):
    service = "supabase_edge_functions"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        project_ref = graphene.String()
        project_name = graphene.String()

    @staticmethod
    def build_options(project_ref, project_name):
        return {
            "project_ref": project_ref,
            "project_name": project_name,
        }

    @classmethod
    def find_conflict(cls, env, credential, options, exclude_sync_id=None):
        # Compare by ref only — project_name is display metadata
        for other_sync in cls.other_syncs(env, exclude_sync_id):
            if other_sync.options.get("project_ref") == options["project_ref"]:
                return "A sync already exists for this Supabase project!"
        return None


class CreateCoolifySync(SyncMutation):
    service = "coolify"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        application_uuid = graphene.String()
        application_name = graphene.String()
        sync_preview = graphene.Boolean(required=False)

    @staticmethod
    def build_options(application_uuid, application_name, sync_preview=False):
        # It goes into the API path, so only a bare Coolify id is accepted
        if not isinstance(application_uuid, str) or not COOLIFY_UUID_PATTERN.fullmatch(
            application_uuid
        ):
            raise GraphQLError("Invalid Coolify application id")

        return {
            "application_uuid": application_uuid,
            "application_name": application_name,
            "sync_preview": bool(sync_preview),
        }

    @classmethod
    def find_conflict(cls, env, credential, options, exclude_sync_id=None):
        # Checked org-wide, not per app: two syncs to one application would
        # delete each other's variables. By uuid only — the name is display
        # metadata.
        for other_sync in cls.other_syncs(env, exclude_sync_id, org_wide=True):
            if other_sync.options.get("application_uuid") == options["application_uuid"]:
                return "A sync already exists for this Coolify application!"
        return None


class CreateVercelSync(SyncMutation):
    service = "vercel"
    conflict_message = "A sync already exists for this Vercel project!"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        team_id = graphene.String()
        team_name = graphene.String()
        project_id = graphene.String()
        project_name = graphene.String()
        environment = graphene.String()
        secret_type = graphene.String()

    @staticmethod
    def build_options(
        team_id,
        team_name,
        project_id,
        project_name,
        environment="production",
        secret_type="encrypted",
    ):
        return {
            "project": {"id": project_id, "name": project_name},
            "team": {"id": team_id, "name": team_name},
            "environment": environment,
            "secret_type": secret_type,
        }


class CreateNetlifySync(SyncMutation):
    service = ServiceConfig.NETLIFY["id"]

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        site_id = graphene.String()
        context = graphene.String()
        branch = graphene.String(required=False)
        secret = graphene.Boolean(required=False)

    @staticmethod
    def build_options(site_id, context, branch=None, secret=False):
        try:
            site_id = validate_netlify_id(site_id)
            context, branch = validate_netlify_context(context, branch, secret)
        except ValueError as e:
            raise GraphQLError(str(e))

        options = {"site": {"id": site_id}, "context": context, "secret": bool(secret)}
        if branch:
            options["branch"] = branch
        return options

    @classmethod
    def check_credential(cls, credential):
        if credential.provider != Providers.NETLIFY["id"]:
            raise GraphQLError("These credentials can't be used with Netlify.")

    @classmethod
    def look_up_options(cls, user, credential, options):
        if not user_has_permission(
            user, "read", "IntegrationCredentials", credential.organisation
        ):
            raise GraphQLError("You don't have permission to access these credentials")

        try:
            site = get_netlify_site(credential.id, options["site"]["id"])
        except NetlifyError as e:
            raise GraphQLError(str(e))
        except Exception as e:
            raise GraphQLError(f"Couldn't reach Netlify: {describe_error(e)}")

        looked_up = {
            "account": {"id": site["account_id"], "name": site["account_name"]},
            "site": {"id": site["id"], "name": site["name"]},
            "context": options["context"],
            "secret": options["secret"],
        }
        if options.get("branch"):
            looked_up["branch"] = options["branch"]
        return looked_up

    @classmethod
    def find_conflict(cls, env, credential, options, exclude_sync_id=None):
        for other_sync in cls.other_syncs(env, exclude_sync_id, org_wide=True):
            if (other_sync.options.get("site") or {}).get("id") == options["site"][
                "id"
            ] and (
                "all" in (options["context"], other_sync.options.get("context"))
                or (
                    other_sync.options.get("context") == options["context"]
                    and other_sync.options.get("branch") == options.get("branch")
                )
            ):
                return "Another sync already writes to this Netlify site and deploy context."
        return None


class CreateAzureKeyVaultSync(SyncMutation):
    service = "azure_key_vault"
    conflict_message = "A sync already exists for this Azure Key Vault configuration!"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        vault_uri = graphene.String()
        sync_mode = graphene.String()
        secret_name = graphene.String(required=False)

    @staticmethod
    def build_options(vault_uri, sync_mode, secret_name=None):
        if sync_mode not in ("individual", "blob"):
            raise GraphQLError("Invalid sync mode. Must be 'individual' or 'blob'.")

        try:
            vault_uri = validate_vault_uri(vault_uri)
        except ValueError as e:
            raise GraphQLError(str(e))

        if sync_mode == "blob" and not secret_name:
            raise GraphQLError("Secret name is required for blob sync mode")

        if secret_name and not re.match(r"^[a-zA-Z0-9-]+$", secret_name):
            raise GraphQLError(
                "Secret name can only contain alphanumeric characters and hyphens"
            )

        options = {
            "vault_uri": vault_uri,
            "sync_mode": sync_mode,
        }

        if sync_mode == "blob":
            options["secret_name"] = secret_name

        return options


class CreateGCPSecretManagerSync(SyncMutation):
    service = ServiceConfig.GCP_SECRET_MANAGER["id"]

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        project_id = graphene.String()
        location = graphene.String()
        sync_mode = graphene.String()
        secret_name = graphene.String(required=False)
        prefix = graphene.String(required=False)
        kms_key_name = graphene.String(required=False)

    @staticmethod
    def build_options(
        project_id,
        location,
        sync_mode,
        secret_name=None,
        prefix=None,
        kms_key_name=None,
    ):
        if sync_mode not in ("individual", "blob"):
            raise GraphQLError("Invalid sync mode. Must be 'individual' or 'blob'.")

        try:
            project_id = validate_project_id(project_id)
            location = validate_location(location)
            kms_key_name = validate_kms_key_name(kms_key_name, location)
            if sync_mode == "blob":
                secret_name = validate_secret_id(secret_name)
            else:
                prefix = validate_prefix(prefix)
        except ValueError as e:
            raise GraphQLError(str(e))

        options = {
            "project_id": project_id,
            "location": location,
            "sync_mode": sync_mode,
        }
        if sync_mode == "blob":
            options["secret_name"] = secret_name
        else:
            options["prefix"] = prefix
        if kms_key_name:
            options["kms_key_name"] = kms_key_name
        return options

    @classmethod
    def check_credential(cls, credential):
        if credential.provider != Providers.GCP["id"]:
            raise GraphQLError(
                "These credentials can't be used with GCP Secret Manager."
            )

    @classmethod
    def find_conflict(cls, env, credential, options, exclude_sync_id=None):
        # Checked org-wide, not per app: two syncs writing the same secret
        # names would fail against each other's ownership labels.
        # Options as stored, when only the credentials change: older ones have no mode
        sync_mode = options.get("sync_mode", "individual")
        target_key = "secret_name" if sync_mode == "blob" else "prefix"
        for other_sync in cls.other_syncs(env, exclude_sync_id, org_wide=True):
            if (
                other_sync.options.get("project_id") == options["project_id"]
                and other_sync.options.get("location") == options["location"]
                and other_sync.options.get("sync_mode", "individual") == sync_mode
                and other_sync.options.get(target_key, "")
                == options.get(target_key, "")
            ):
                return (
                    "Another sync already writes to these secrets in this project "
                    "and location."
                )
        return None


class DeleteSync(graphene.Mutation):
    class Arguments:
        sync_id = graphene.ID()

    ok = graphene.Boolean()

    @classmethod
    def mutate(cls, root, info, sync_id):
        env_sync = EnvironmentSync.objects.get(id=sync_id)

        if not user_can_access_environment(
            info.context.user.userId, env_sync.environment.id
        ):
            raise GraphQLError("You don't have access to this environment")

        if not user_has_permission(
            info.context.user,
            "delete",
            "Integrations",
            env_sync.environment.app.organisation,
            True,
            app=env_sync.environment.app,
        ):
            raise GraphQLError("You don't have permission to delete Integrations")

        env_sync.delete()

        return DeleteSync(ok=True)


class ToggleSyncActive(graphene.Mutation):
    class Arguments:
        sync_id = graphene.ID()

    ok = graphene.Boolean()

    @classmethod
    def mutate(cls, root, info, sync_id):
        env_sync = EnvironmentSync.objects.get(id=sync_id)

        if not user_can_access_environment(
            info.context.user.userId, env_sync.environment.id
        ):
            raise GraphQLError("You don't have access to this environment")

        if not user_has_permission(
            info.context.user,
            "update",
            "Integrations",
            env_sync.environment.app.organisation,
            True,
            app=env_sync.environment.app,
        ):
            raise GraphQLError("You don't have permission to update Integrations")

        env_sync.is_active = not env_sync.is_active
        # Only what changed: the row was read a while ago, and its path may
        # have been rewritten since by a folder rename.
        env_sync.save(update_fields=["is_active", "updated_at"])

        if env_sync.is_active:
            trigger_sync_tasks(env_sync)
        else:
            # A run queued before the pause would still go ahead
            cancel_sync_tasks(env_sync)

        return ToggleSyncActive(ok=True)


class TriggerSync(graphene.Mutation):
    class Arguments:
        sync_id = graphene.ID()

    sync = graphene.Field(EnvironmentSyncType)

    @classmethod
    def mutate(cls, root, info, sync_id):
        env_sync = EnvironmentSync.objects.get(id=sync_id)

        if not user_can_access_environment(
            info.context.user.userId, env_sync.environment.id
        ):
            raise GraphQLError("You don't have access to this environment")

        # Match the console gate: creating a sync also triggers it, so either
        # permission may run one
        can_trigger = any(
            user_has_permission(
                info.context.user,
                action,
                "Integrations",
                env_sync.environment.app.organisation,
                True,
                app=env_sync.environment.app,
            )
            for action in ("update", "create")
        )
        if not can_trigger:
            raise GraphQLError("You don't have permission to trigger syncs")

        trigger_sync_tasks(env_sync)

        return TriggerSync(sync=env_sync)


class UpdateSyncAuthentication(graphene.Mutation):
    class Arguments:
        sync_id = graphene.ID()
        credential_id = graphene.ID()

    sync = graphene.Field(EnvironmentSyncType)

    @classmethod
    def mutate(cls, root, info, sync_id, credential_id):
        env_sync = EnvironmentSync.objects.get(id=sync_id)

        if not user_can_access_environment(
            info.context.user.userId, env_sync.environment.id
        ):
            raise GraphQLError("You don't have access to this environment")

        if not user_has_permission(
            info.context.user,
            "update",
            "Integrations",
            env_sync.environment.app.organisation,
            True,
            app=env_sync.environment.app,
        ):
            raise GraphQLError("You don't have permission to update Integrations")

        authentication = ProviderCredentials.integrations.get(id=credential_id)
        if authentication.organisation != env_sync.environment.app.organisation:
            raise GraphQLError(
                "The credential provided does not belong to this organization."
            )

        # As with the switch above: not the path a rename may have moved
        update_fields = ["authentication", "updated_at"]
        if env_sync.service == ServiceConfig.GITLAB_CI["id"]:
            gitlab_host = get_gitlab_host(authentication.credentials)
            check_gitlab_host_change([env_sync], gitlab_host, info.context.user)
            if get_sync_gitlab_host(env_sync) != gitlab_host:
                env_sync.options = forget_gitlab_resource_id(env_sync.options)
                update_fields.append("options")

        with transaction.atomic():
            # By the locked row: an edit may have moved the sync since
            locked = EnvironmentSync.objects.select_for_update().get(id=env_sync.id)
            _check_synced_references(
                info.context.user, locked.environment, locked.path
            )
            env_sync.authentication_id = credential_id
            env_sync.save(update_fields=update_fields)

        return UpdateSyncAuthentication(sync=env_sync)


class UpdateSync(graphene.Mutation):
    """
    Edits a sync. An environment, folder or credentials left out stay as they are.
    The options, when given, are all of the service's: the arguments of its create
    mutation, by GraphQL name. An optional one left out takes its default, as it
    would for a new sync, and not what the sync has.
    """

    class Arguments:
        sync_id = graphene.ID(required=True)
        env_id = graphene.ID(required=False)
        path = graphene.String(required=False)
        credential_id = graphene.ID(required=False)
        options = GenericScalar(required=False)

    sync = graphene.Field(EnvironmentSyncType)

    @classmethod
    def mutate(
        cls,
        root,
        info,
        sync_id,
        env_id=None,
        path=None,
        credential_id=None,
        options=None,
    ):
        user = info.context.user
        env_sync = EnvironmentSync.objects.get(id=sync_id, deleted_at=None)
        app = env_sync.environment.app

        if not user_can_access_environment(user.userId, env_sync.environment.id):
            raise GraphQLError("You don't have access to this environment")

        if not user_has_permission(
            user, "update", "Integrations", app.organisation, True, app=app
        ):
            raise GraphQLError("You don't have permission to update Integrations")

        sync_mutation = SYNC_MUTATIONS.get(env_sync.service)
        if sync_mutation is None:
            raise GraphQLError("This sync can't be edited")

        env = env_sync.environment
        if env_id is not None and str(env_id) != str(env.id):
            env = Environment.objects.get(id=env_id)
            if str(env.app_id) != str(app.id):
                raise GraphQLError("A sync can only move to an environment of its App")
            if not user_can_access_environment(user.userId, env.id):
                raise GraphQLError("You don't have access to this environment")

        new_path = env_sync.path if path is None else normalize_path_string(path)
        if (
            str(env.id) != str(env_sync.environment_id) or new_path != env_sync.path
        ) and not Secret.objects.filter(
            environment=env, path=new_path, deleted_at=None
        ).exists():
            # Most services take a sync of no secrets as "delete everything"
            raise GraphQLError(
                "There are no secrets in this environment and folder. A sync from "
                "here would remove the secrets it has already sent, so add some first."
            )

        credential = env_sync.authentication
        if credential_id is not None and str(credential_id) != str(
            env_sync.authentication_id
        ):
            credential = ProviderCredentials.integrations.get(id=credential_id)
            if credential.organisation != app.organisation:
                raise GraphQLError(
                    "The credential provided does not belong to this organization."
                )
        if credential is None:
            raise GraphQLError("Choose the credentials this sync should use")
        sync_mutation.check_credential(credential)

        new_options = env_sync.options
        if options is not None:
            new_options = sync_mutation.look_up_options(
                user,
                credential,
                sync_mutation.build_options(
                    **sync_mutation.arguments_from_options(info.schema, options)
                ),
            )

        options_changed = new_options != env_sync.options
        credential_changed = str(credential.id) != str(env_sync.authentication_id)
        moves_gitlab_host = False
        if (
            env_sync.service == ServiceConfig.GITLAB_CI["id"]
            and credential_changed
            and not options_changed
        ):
            # As in UpdateSyncAuthentication: a new token for the same instance is fine
            gitlab_host = get_gitlab_host(credential.credentials)
            check_gitlab_host_change([env_sync], gitlab_host, user)
            moves_gitlab_host = get_sync_gitlab_host(env_sync) != gitlab_host
        elif options_changed or credential_changed:
            conflict = sync_mutation.find_conflict(
                env, credential, new_options, exclude_sync_id=env_sync.id
            )
            if conflict:
                raise GraphQLError(conflict)

        with transaction.atomic():
            # Only what changed: a folder rename may have moved the path since
            # the row was read
            env_sync = EnvironmentSync.objects.select_for_update().get(id=env_sync.id)
            changed = []
            if env_id is not None and str(env.id) != str(env_sync.environment_id):
                env_sync.environment = env
                changed.append("environment")
            if path is not None and normalize_path_string(path) != env_sync.path:
                env_sync.path = normalize_path_string(path)
                changed.append("path")
            if credential_id is not None and str(credential.id) != str(
                env_sync.authentication_id
            ):
                env_sync.authentication = credential
                changed.append("authentication")
            if options is not None and new_options != env_sync.options:
                env_sync.options = new_options
                changed.append("options")
            elif moves_gitlab_host and "resource_id" in env_sync.options:
                # The ID is the old instance's: there the path finds the project again
                env_sync.options = forget_gitlab_resource_id(env_sync.options)
                changed.append("options")
            if changed:
                # By the locked row: another edit may have changed the rest of it
                _check_synced_references(user, env_sync.environment, env_sync.path)
                env_sync.save(update_fields=[*changed, "updated_at"])

        if changed and env_sync.is_active:
            trigger_sync_tasks(env_sync)
        elif changed:
            # A run queued before the pause would send the sync as it was
            cancel_sync_tasks(env_sync)

        return UpdateSync(sync=env_sync)


class CreateCloudflareWorkersSync(SyncMutation):
    service = "cloudflare_workers"
    conflict_message = "A sync already exists for this Cloudflare Worker!"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        worker_name = graphene.String()

    @staticmethod
    def build_options(worker_name):
        return {
            "worker_name": worker_name,
        }


class CreateRenderSync(SyncMutation):
    service = "render"
    conflict_message = "A sync already exists for this Render service!"

    class Arguments:
        env_id = graphene.ID()
        path = graphene.String()
        credential_id = graphene.ID()
        resource_id = graphene.String()
        resource_name = graphene.String()
        resource_type = graphene.Argument(RenderResourceType)
        secret_file_name = graphene.String(required=False)

    @staticmethod
    def build_options(resource_id, resource_name, resource_type, secret_file_name):
        return {
            "resource_id": resource_id,
            "resource_name": resource_name,
            "resource_type": resource_type.value,
            "secret_file_name": secret_file_name,
        }


# The create mutation of each service, whose arguments UpdateSync takes as options
SYNC_MUTATIONS = {
    mutation.service: mutation for mutation in SyncMutation.__subclasses__()
}
