from __future__ import annotations

from django.apps import apps
from django.core.exceptions import ValidationError

from api.utils.crypto import decrypt_asymmetric
from api.utils.secrets import (
    check_for_duplicates_blind,
    compute_key_digest,
    get_environment_keys,
)
from api.utils.syncing.auth import get_credentials
from ee.integrations.secrets.providers.base import ExistingCredential
from ee.integrations.secrets.providers.exceptions import ProviderConfigError, ProviderError

from .providers import get_provider


def validate_key_map(
    key_map: list[dict],
    provider_id: str,
    environment,
    path: str,
    rotating_secret_id: str | None = None,
) -> list[dict]:
    """Validate key_map entries, attaching digests and rejecting duplicates at the same path."""
    provider_cls = get_provider(provider_id)
    valid_output_ids = {f.id for f in provider_cls.output_schema}

    env_pubkey, env_privkey = get_environment_keys(environment.id)

    enriched = []
    for entry in key_map or []:
        if not isinstance(entry, dict):
            raise ValidationError(f"Invalid key_map entry (must be dict): {entry}")
        key_id = entry.get("id")
        encrypted_key_name = entry.get("key_name")
        if not key_id or not encrypted_key_name:
            raise ValidationError("key_map entries require id and key_name")
        if key_id not in valid_output_ids:
            raise ValidationError(
                f"Invalid key id '{key_id}' for provider '{provider_id}'"
            )
        decrypted = decrypt_asymmetric(encrypted_key_name, env_privkey, env_pubkey)
        digest = compute_key_digest(decrypted, environment.id)
        enriched.append(
            {
                "id": key_id,
                "key_name": encrypted_key_name,
                "key_digest": digest,
                "keyDigest": digest,
                "path": path,
                "rotating_secret_id": rotating_secret_id,
            }
        )

    seen_digests: set[str] = set()
    for e in enriched:
        if e["key_digest"] in seen_digests:
            raise ValidationError(
                "Two outputs share the same secret key. Pick a unique secret key for each output."
            )
        seen_digests.add(e["key_digest"])

    if check_for_duplicates_blind(enriched, environment):
        raise ValidationError("One or more secret keys already exist at this path")

    masked_map = {f.id: f.masked for f in provider_cls.output_schema}
    return [
        {
            "id": e["id"],
            "key_name": e["key_name"],
            "key_digest": e["key_digest"],
            "masked": masked_map.get(e["id"], True),
        }
        for e in enriched
    ]


def validate_provider_config(provider_id: str, config: dict) -> None:
    provider_cls = get_provider(provider_id)
    effective = {
        f.id: f.default for f in provider_cls.config_schema if f.default is not None
    } | config
    for field in provider_cls.config_schema:
        if field.required and field.applies_to(effective) and field.id not in config:
            if field.default is None:
                raise ProviderConfigError(
                    f"Missing required config field: {field.id}",
                    user_message=f"'{field.label}' is required.",
                )
    provider_cls.validate_config(config)


def target_in_use(organisation, authentication_id, provider_id: str, config: dict, *, exclude_id=None) -> bool:
    """Whether another rotating secret rotates the same user with the same
    root credentials. Both would fight over its keys or passwords."""
    RotatingSecret = apps.get_model("api", "RotatingSecret")
    target = get_provider(provider_id).target(config or {})
    if not target:
        return False
    others = RotatingSecret.objects.filter(
        environment__app__organisation=organisation,
        authentication_id=authentication_id,
        deleted_at__isnull=True,
    ).exclude(id=exclude_id)
    for other in others:
        try:
            if get_provider(other.provider).target(other.config or {}) == target:
                return True
        except ProviderError:
            continue
    return False


def untracked_credentials(
    organisation, authentication_id, provider_id: str, config: dict, *, caller_id: str = ""
) -> list[ExistingCredential]:
    """What is live on the config's user that no rotating secret tracks."""
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    existing = get_provider(provider_id).existing_credentials(
        get_credentials(authentication_id), config or {}, caller_id=caller_id
    )
    if not existing:
        return []
    tracked = set(
        RotatingSecretCredential.objects.filter(
            rotating_secret__environment__app__organisation=organisation,
            rotating_secret__deleted_at__isnull=True,
            provider_credential_id__in=[c.id for c in existing],
        )
        .exclude(status=RotatingSecretCredential.REVOKED)
        .values_list("provider_credential_id", flat=True)
    )
    return [c for c in existing if c.id not in tracked]


def auto_enable_sse(app) -> None:

    if app.sse_enabled:
        return
    app.sse_enabled = True
    app.save(update_fields=["sse_enabled"])


def assert_sse_enabled(app) -> None:
    if not app.sse_enabled:
        raise ValidationError(
            "Server-Side Encryption must be enabled on this App before "
            "creating a rotating secret. Enable SSE in the App settings."
        )
