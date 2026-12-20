"""AWS ElastiCache provider: rotates the password of a Valkey or Redis OSS user.

ElastiCache users hold up to two passwords, so the previous password keeps
working until its revocation delay ends.
"""

from __future__ import annotations

import itertools
import re
import secrets
import string
import time

from botocore.exceptions import BotoCoreError, ClientError

from .aws import (
    OWNER_TAG,
    USER_MODE_CREATE,
    USER_MODE_EXISTING,
    _client as client,
    _translate_error as translate_error,
    error_code,
)
from .base import (
    ConfigSchemaField,
    CredentialProvider,
    MintResult,
    OutputSchemaField,
    ResourceOption,
)
from .exceptions import ProviderConfigError, ProviderNotFound

_USER_ID_RE = re.compile(r"[a-zA-Z][a-zA-Z0-9-]{0,39}")
_USER_NAME_RE = re.compile(r"[\w.@-]{1,120}", re.ASCII)
_REGION_RE = re.compile(r"[a-z]{2}(?:-[a-z]+)+-\d{1,2}")
_PASSWORD_ALPHABET = string.ascii_letters + string.digits
_PASSWORD_LENGTH = 40
_MAX_PAGES = 20
_NOT_FOUND = frozenset({"UserNotFound", "UserGroupNotFound"})
_BUSY = frozenset({"InvalidUserState", "InvalidUserGroupState"})
_ENGINES = ["valkey", "redis"]

_EXISTING = {"user_mode": [USER_MODE_EXISTING]}
_CREATE = {"user_mode": [USER_MODE_CREATE]}


def _new_password() -> str:
    return "".join(secrets.choice(_PASSWORD_ALPHABET) for _ in range(_PASSWORD_LENGTH))


def _encode_provider_id(region: str, user_id: str) -> str:
    # The suffix tells the passwords of one user apart.
    return f"{region}:{user_id}:{secrets.token_hex(4)}"


def _decode_provider_id(provider_credential_id: str) -> tuple[str, str]:
    parts = provider_credential_id.split(":")
    if len(parts) != 3 or not all(parts):
        raise ProviderConfigError(
            f"Malformed provider credential ID: {provider_credential_id!r}",
            user_message=(
                "This credential's ID isn't in the 'region:user ID' format. "
                "Change the user's passwords manually in AWS."
            ),
        )
    return parts[0], parts[1]


def _creating(config: dict) -> bool:
    return config.get("user_mode") == USER_MODE_CREATE


def _user_id(config: dict) -> str:
    return config["new_user_id"] if _creating(config) else config["user_id"]


def _passwords(live_values: list[dict] | None, limit: int) -> list[str]:
    return [v["password"] for v in live_values or [] if v.get("password")][:limit]


def _describe_user(ec, user_id: str) -> dict | None:
    try:
        users = ec.describe_users(UserId=user_id).get("Users") or []
    except ClientError as e:
        if error_code(e) == "UserNotFound":
            return None
        raise
    return users[0] if users else None


def _owner(ec, user: dict) -> str | None:
    tags = ec.list_tags_for_resource(ResourceName=user["ARN"]).get("TagList") or []
    return next((t.get("Value") for t in tags if t.get("Key") == OWNER_TAG), None)


def _translate(error: Exception, action: str, subject: str):
    return translate_error(
        error, action, subject, not_found_codes=_NOT_FOUND, transient_codes=_BUSY
    )


class AWSElastiCacheProvider(CredentialProvider):
    id = "aws_elasticache"
    name = "AWS ElastiCache"
    key_name_prefix = "REDIS"
    credential_id_label = "Region:user ID"
    credential_provider = "aws"
    extra_credential_providers = ("aws_assume_role",)
    max_live_credentials = 2
    uses_live_values = True
    ready_timeout_seconds = 45

    config_schema = [
        ConfigSchemaField(
            id="region",
            label="Region",
            required=True,
            default="us-east-1",
            help_text="The region of the cache and its users.",
        ),
        ConfigSchemaField(
            id="user_mode",
            label="ElastiCache user",
            required=True,
            default=USER_MODE_EXISTING,
            choices=[USER_MODE_EXISTING, USER_MODE_CREATE],
            choice_labels={
                USER_MODE_EXISTING: "An existing user",
                USER_MODE_CREATE: "A new user that Phase creates",
            },
            help_url="https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Clusters.RBAC.html",
            help_text=(
                "Valkey and Redis OSS users with password authentication. Phase "
                "deletes a user it created when you delete this rotating secret."
            ),
        ),
        ConfigSchemaField(
            id="user_id",
            label="Existing user",
            required=True,
            resource_type="elasticache_user",
            depends_on=["region"],
            visible_when=_EXISTING,
            help_text=(
                "The first rotation replaces the user's current password, so "
                "update anything that still uses it."
            ),
        ),
        ConfigSchemaField(
            id="new_user_id",
            label="User ID",
            required=True,
            visible_when=_CREATE,
            help_text="Starts with a letter: letters, digits and hyphens, up to 40.",
        ),
        ConfigSchemaField(
            id="new_user_name",
            label="Username",
            required=True,
            visible_when=_CREATE,
            help_text="The name clients log in with.",
        ),
        ConfigSchemaField(
            id="engine",
            label="Engine",
            required=True,
            default="valkey",
            choices=_ENGINES,
            choice_labels={"valkey": "Valkey", "redis": "Redis OSS"},
            visible_when=_CREATE,
        ),
        ConfigSchemaField(
            id="access_string",
            label="Access string",
            required=True,
            default="on ~* +@all",
            visible_when=_CREATE,
            help_url="https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Clusters.RBAC.html#Access-string",
            help_text="The user's permissions, in Redis ACL syntax.",
        ),
        ConfigSchemaField(
            id="user_group_id",
            label="User group",
            required=True,
            resource_type="elasticache_user_group",
            depends_on=["region"],
            visible_when=_CREATE,
            help_text="Phase adds the user to this group, so caches using it accept the user.",
        ),
    ]

    output_schema = [
        OutputSchemaField(
            id="username",
            label="Username",
            masked=False,
            help_text="The ElastiCache username.",
        ),
        OutputSchemaField(
            id="password",
            label="Password",
            masked=True,
            help_text="The user's current password.",
        ),
    ]

    @classmethod
    def validate_config(cls, config: dict) -> None:
        region = config.get("region")
        if not isinstance(region, str) or not _REGION_RE.fullmatch(region):
            raise ProviderConfigError(
                f"Invalid region: {region!r}",
                user_message="Enter the cache's region, such as eu-central-1.",
            )
        mode = config.get("user_mode") or USER_MODE_EXISTING
        if mode not in (USER_MODE_EXISTING, USER_MODE_CREATE):
            raise ProviderConfigError(
                f"Unknown user_mode: {mode!r}",
                user_message="Choose an existing user or a new one.",
            )
        field = "new_user_id" if mode == USER_MODE_CREATE else "user_id"
        user_id = config.get(field)
        if not isinstance(user_id, str) or not _USER_ID_RE.fullmatch(user_id):
            raise ProviderConfigError(
                f"Invalid user ID: {user_id!r}",
                user_message=(
                    "A user ID starts with a letter and has only letters, digits "
                    "and hyphens, up to 40."
                ),
            )
        if mode != USER_MODE_CREATE:
            return
        if user_id == "default":
            raise ProviderConfigError(
                "Can't create the default user",
                user_message="Pick a user ID other than 'default'.",
            )
        user_name = config.get("new_user_name")
        if not isinstance(user_name, str) or not _USER_NAME_RE.fullmatch(user_name):
            raise ProviderConfigError(
                f"Invalid username: {user_name!r}",
                user_message="Enter a username: letters, digits and . _ @ -.",
            )
        if config.get("engine") not in _ENGINES:
            raise ProviderConfigError(
                f"Unknown engine: {config.get('engine')!r}",
                user_message="Choose Valkey or Redis OSS.",
            )
        access_string = config.get("access_string")
        if not isinstance(access_string, str) or not access_string.strip():
            raise ProviderConfigError(
                "access_string is required",
                user_message="Enter the user's access string, such as 'on ~* +@all'.",
            )
        if not config.get("user_group_id"):
            raise ProviderConfigError(
                "user_group_id is required",
                user_message="Pick the user group to add the user to.",
            )

    @classmethod
    def validate_root_credentials(cls, root_creds: dict) -> bool:
        try:
            client(root_creds, "sts").get_caller_identity()
            return True
        except Exception:
            return False

    @classmethod
    def list_resources(
        cls,
        root_creds: dict,
        resource_type: str,
        config: dict | None = None,
    ) -> list[ResourceOption]:
        region = (config or {}).get("region")
        if resource_type not in ("elasticache_user", "elasticache_user_group"):
            return super().list_resources(root_creds, resource_type, config)
        if not isinstance(region, str) or not _REGION_RE.fullmatch(region):
            raise ProviderConfigError(
                "region is required to list ElastiCache resources",
                user_message="Enter the region first.",
            )
        options: list[ResourceOption] = []
        try:
            ec = client(root_creds, "elasticache", region)
            if resource_type == "elasticache_user":
                pages = ec.get_paginator("describe_users").paginate()
                for page in itertools.islice(pages, _MAX_PAGES):
                    for user in page.get("Users") or []:
                        auth = (user.get("Authentication") or {}).get("Type") or ""
                        options.append(
                            ResourceOption(
                                id=user["UserId"],
                                name=user.get("UserName") or user["UserId"],
                                description=" · ".join(
                                    part
                                    for part in (user.get("Engine"), auth, user.get("AccessString"))
                                    if part
                                ),
                            )
                        )
            else:
                pages = ec.get_paginator("describe_user_groups").paginate()
                for page in itertools.islice(pages, _MAX_PAGES):
                    for group in page.get("UserGroups") or []:
                        caches = [
                            *(group.get("ReplicationGroups") or []),
                            *(group.get("ServerlessCaches") or []),
                        ]
                        options.append(
                            ResourceOption(
                                id=group["UserGroupId"],
                                name=group["UserGroupId"],
                                description=" · ".join(
                                    part
                                    for part in (
                                        group.get("Engine"),
                                        ", ".join(caches) if caches else "no caches",
                                    )
                                    if part
                                ),
                            )
                        )
        except (ClientError, BotoCoreError) as e:
            raise _translate(e, "list", region) from e
        return options

    @classmethod
    def _wait_until_active(cls, ec, user_id: str) -> bool:
        """Whether the user finished applying its new passwords. Until then a
        cache may still refuse the new one."""
        deadline = time.monotonic() + cls.ready_timeout_seconds
        while True:
            user = _describe_user(ec, user_id)
            if user and user.get("Status") == "active":
                return True
            if time.monotonic() >= deadline:
                return False
            time.sleep(3)

    @classmethod
    def mint(
        cls,
        root_creds: dict,
        config: dict,
        *,
        caller_id: str,
        live_values: list[dict] | None = None,
    ) -> MintResult:
        region = config["region"]
        user_id = _user_id(config)
        password = _new_password()
        # The newest live password stays valid next to the new one.
        passwords = [*_passwords(live_values, 1), password]
        created = False
        try:
            ec = client(root_creds, "elasticache", region)
            user = _describe_user(ec, user_id)
            if user is None and _creating(config):
                user = ec.create_user(
                    UserId=user_id,
                    UserName=config["new_user_name"],
                    Engine=config["engine"],
                    AccessString=config["access_string"],
                    AuthenticationMode={"Type": "password", "Passwords": [password]},
                    Tags=[{"Key": OWNER_TAG, "Value": caller_id}],
                )
                created = True
            elif user is None:
                raise ProviderConfigError(
                    f"ElastiCache user {user_id} not found in {region}",
                    user_message=f"ElastiCache user '{user_id}' wasn't found in {region}.",
                )
            else:
                if _creating(config) and _owner(ec, user) != caller_id:
                    raise ProviderConfigError(
                        f"ElastiCache user {user_id} exists and wasn't created for this rotating secret",
                        user_message=(
                            f"An ElastiCache user '{user_id}' already exists. To rotate "
                            "its password, choose it as an existing user, or pick "
                            "another ID."
                        ),
                    )
                if (user.get("Authentication") or {}).get("Type") == "iam":
                    raise ProviderConfigError(
                        f"ElastiCache user {user_id} uses IAM authentication",
                        user_message=(
                            f"ElastiCache user '{user_id}' signs in with IAM, so it "
                            "has no password to rotate."
                        ),
                    )
                ec.modify_user(
                    UserId=user_id,
                    AuthenticationMode={"Type": "password", "Passwords": passwords},
                )
            if _creating(config) and config["user_group_id"] not in (user.get("UserGroupIds") or []):
                ec.modify_user_group(
                    UserGroupId=config["user_group_id"], UserIdsToAdd=[user_id]
                )
            active = cls._wait_until_active(ec, user_id)
        except (ClientError, BotoCoreError) as e:
            raise _translate(e, "mint", user_id) from e

        return MintResult(
            provider_credential_id=_encode_provider_id(region, user_id),
            values={"username": user.get("UserName") or user_id, "password": password},
            metadata={
                "region": region,
                "user_id": user_id,
                "user_created": created,
                "passwords_kept": len(passwords) - 1,
                "usable_when_published": active,
            },
        )

    @classmethod
    def revoke(
        cls,
        root_creds: dict,
        provider_credential_id: str,
        *,
        live_values: list[dict] | None = None,
    ) -> dict | None:
        region, user_id = _decode_provider_id(provider_credential_id)
        # Keep the passwords still in use. With none left, a password nobody
        # knows makes sure the revoked one stops working.
        passwords = _passwords(live_values, 2) or [_new_password()]
        try:
            ec = client(root_creds, "elasticache", region)
            ec.modify_user(
                UserId=user_id,
                AuthenticationMode={"Type": "password", "Passwords": passwords},
            )
        except (ClientError, BotoCoreError) as e:
            raise _translate(e, "revoke", user_id) from e
        return {"region": region, "user_id": user_id, "passwords_kept": len(_passwords(live_values, 2))}

    @classmethod
    def teardown(cls, root_creds: dict, config: dict, *, caller_id: str) -> dict | None:
        if not _creating(config):
            return None
        region = config.get("region")
        user_id = config.get("new_user_id") or ""
        try:
            ec = client(root_creds, "elasticache", region)
            user = _describe_user(ec, user_id)
            if user is None or _owner(ec, user) != caller_id:
                return {"user_id": user_id, "deleted": False}
            for group_id in user.get("UserGroupIds") or []:
                try:
                    ec.modify_user_group(UserGroupId=group_id, UserIdsToRemove=[user_id])
                except ClientError as e:
                    if error_code(e) not in _NOT_FOUND:
                        raise
            ec.delete_user(UserId=user_id)
        except (ClientError, BotoCoreError) as e:
            error = _translate(e, "teardown", user_id)
            if isinstance(error, ProviderNotFound):
                return {"user_id": user_id, "deleted": False}
            raise error from e
        return {"user_id": user_id, "deleted": True}
