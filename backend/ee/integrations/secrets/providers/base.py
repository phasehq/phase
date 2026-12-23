"""Credential-provider base class.

Generic over rotation / dynamic-secret callers — the provider only cares
about minting a credential and revoking it. The caller passes a free-form
`caller_id` it can use to build deterministic resource names at the
provider (rotation passes the rotating-secret id; a lease would pass the
lease id).
"""

import abc
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, ClassVar

from .exceptions import ProviderConfigError


@dataclass
class CredentialSchemaField:
    id: str
    label: str
    required: bool = True
    masked: bool = False
    help_text: str = ""


@dataclass
class ConfigSchemaField:
    id: str
    label: str
    required: bool = True
    field_type: str = "string"
    default: Any = None
    help_text: str = ""
    help_url: str = ""
    # The whole value's format, as a regex that also works in an HTML pattern attribute.
    pattern: str = ""
    choices: list[str] = field(default_factory=list)
    # Display names for choices, by choice.
    choice_labels: dict[str, str] = field(default_factory=dict)
    # Options are loaded from the provider via list_resources(resource_type).
    resource_type: str = ""
    # Config fields whose values list_resources needs to scope the options.
    depends_on: list[str] = field(default_factory=list)
    # Shown, and required, only while another field has one of these values,
    # e.g. {"user_mode": ["create"]}.
    visible_when: dict[str, list[str]] = field(default_factory=dict)
    # A choice field that also lists resources: picking one sets this field to
    # picks["value"] and stores the resource in picks["field"]. A name typed for
    # a new one fills picks["new_fields"].
    picks: dict[str, Any] = field(default_factory=dict)

    def applies_to(self, config: dict) -> bool:
        return all(
            config.get(other, None) in values
            for other, values in self.visible_when.items()
        )


@dataclass
class OutputSchemaField:
    id: str
    label: str
    masked: bool = True
    help_text: str = ""


@dataclass
class ResourceOption:
    id: str
    name: str
    description: str = ""


@dataclass
class ExistingCredential:
    id: str
    name: str
    is_active: bool = True
    created_at: datetime | None = None
    last_used_at: datetime | None = None
    # e.g. "s3 in us-east-1"
    last_used_by: str = ""
    # False when the provider wouldn't say, which isn't "never used".
    last_use_known: bool = True
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class TemplateImportSpec:
    label: str
    help_text: str = ""


@dataclass
class MintResult:
    provider_credential_id: str
    values: dict[str, str]
    metadata: dict[str, Any] = field(default_factory=dict)
    # For a credential the provider takes a few seconds to accept. Returns
    # once it does, or after a timeout.
    wait_until_usable: Callable[[], None] | None = None
    # False while steps are left for finish_mint.
    finished: bool = True


class CredentialProvider(abc.ABC):
    id: ClassVar[str]
    name: ClassVar[str]
    credential_schema: ClassVar[list[CredentialSchemaField]] = []
    config_schema: ClassVar[list[ConfigSchemaField]] = []
    output_schema: ClassVar[list[OutputSchemaField]] = []
    # Prefills the output -> secret key mapping, e.g. OPEN_AI_API_KEY.
    key_name_prefix: ClassVar[str] = ""
    # What provider_credential_id is called in the provider's own UI.
    credential_id_label: ClassVar[str] = "Credential ID"
    template_import: ClassVar[TemplateImportSpec | None] = None
    # The ProviderCredentials.provider type used as root credentials, when it
    # isn't the provider's own id.
    credential_provider: ClassVar[str | None] = None
    # Other ProviderCredentials.provider types usable as root credentials.
    extra_credential_providers: ClassVar[tuple[str, ...]] = ()
    # How many credentials can be live at the provider at once. Before a
    # rotation that would exceed it, the oldest expiring one is revoked early.
    max_live_credentials: ClassVar[int | None] = None
    # mint() and revoke() also receive the values of the other live
    # credentials, for providers that replace a whole set at once.
    uses_live_values: ClassVar[bool] = False
    # The shortest rotation interval the provider can keep up with.
    min_rotation_interval: ClassVar[timedelta] = timedelta(minutes=1)
    # The provider takes minutes to apply a change and refuses another until
    # then. A new credential is only served once it's done.
    applies_slowly: ClassVar[bool] = False
    # Config fields naming the user a rotating secret rotates. A copy into
    # another environment leaves them out.
    target_fields: ClassVar[tuple[str, ...]] = ()

    @classmethod
    @abc.abstractmethod
    def validate_config(cls, config: dict) -> None:
        """Raise ProviderConfigError if the per-secret config is invalid."""

    @classmethod
    @abc.abstractmethod
    def validate_root_credentials(cls, root_creds: dict) -> bool:
        """Lightweight check that root creds work. Returns True/False."""

    @classmethod
    @abc.abstractmethod
    def mint(
        cls,
        root_creds: dict,
        config: dict,
        *,
        caller_id: str,
    ) -> MintResult:
        """Create a new credential at the provider. Raises ProviderError on failure."""

    @classmethod
    @abc.abstractmethod
    def revoke(
        cls,
        root_creds: dict,
        provider_credential_id: str,
    ) -> dict | None:
        """Revoke a credential by its provider-side ID. 404 must raise ProviderNotFound."""

    @classmethod
    def is_settled(cls, root_creds: dict, config: dict) -> bool:
        """Whether the last change to this config's user has been applied, for
        providers with applies_slowly."""
        return True

    @classmethod
    def finish_mint(cls, root_creds: dict, config: dict) -> bool:
        """Take the next step of a mint that couldn't do them all at once.
        True when there's none left. Only called once settled."""
        return True

    @classmethod
    def existing_credentials(
        cls, root_creds: dict, config: dict, *, caller_id: str = ""
    ) -> list[ExistingCredential]:
        """What counts towards max_live_credentials for this config's user,
        whoever made it. `id` is in provider_credential_id format. Raises if
        the caller may not rotate that user, as mint() would."""
        return []

    @classmethod
    def accepted_credential_providers(cls) -> tuple[str, ...]:
        return (cls.credential_provider or cls.id, *cls.extra_credential_providers)

    @classmethod
    def accepts_credentials(cls, credential_provider: str) -> bool:
        """Whether a ProviderCredentials.provider type can serve as root credentials."""
        return credential_provider in cls.accepted_credential_providers()

    @classmethod
    def teardown(cls, root_creds: dict, config: dict, *, caller_id: str) -> dict | None:
        """Remove what mint() set up beyond the credentials themselves, once
        the rotating secret is deleted and its credentials are revoked."""
        return None

    @classmethod
    def has_teardown(cls) -> bool:
        return getattr(cls.teardown, "__func__", None) is not CredentialProvider.teardown.__func__

    @classmethod
    def target(cls, config: dict) -> str | None:
        """What this config rotates at the provider, when two rotating
        secrets can't share it. Unique within an account."""
        return None

    @classmethod
    def account(cls, root_creds: dict) -> str | None:
        """The provider account these credentials are for. A provider that has
        one also puts it in every credential's metadata, as account_id."""
        return None

    @classmethod
    def import_config_from_template(
        cls,
        root_creds: dict,
        template_ref: str,
    ) -> dict | None:
        """Return a config dict shaped like mint() accepts, or None if unsupported."""
        return None

    @classmethod
    def list_resources(
        cls,
        root_creds: dict,
        resource_type: str,
        config: dict | None = None,
    ) -> list[ResourceOption]:
        """List options for config fields that declare this resource_type."""
        raise ProviderConfigError(
            f"{cls.name} does not list '{resource_type}' resources",
            user_message=f"{cls.name} can't list these options.",
        )
