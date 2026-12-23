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
from datetime import timedelta

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from .aws import (
    OWNER_TAG,
    USER_MODE_CREATE,
    USER_MODE_EXISTING,
    _client as client,
    _translate_error as translate_error,
    account_of,
    error_code,
    other_account,
    owned_elsewhere,
)
from .base import (
    ConfigSchemaField,
    CredentialProvider,
    MintResult,
    OutputSchemaField,
    ResourceOption,
)
from .exceptions import ProviderBusyError, ProviderConfigError, ProviderNotFound

_USER_ID_RE = re.compile(r"[a-zA-Z][a-zA-Z0-9-]{0,39}")
_USER_NAME_RE = re.compile(r"[\w.@-]{1,120}", re.ASCII)
_REGION_RE = re.compile(r"[a-z]{2}(?:-[a-z]+)+-\d{1,2}")
# From boto3's bundled data, so no request is made.
ELASTICACHE_REGIONS = [
    region
    for partition in ("aws", "aws-us-gov", "aws-cn")
    for region in boto3.Session().get_available_regions(
        "elasticache", partition_name=partition
    )
]
_PASSWORD_ALPHABET = string.ascii_letters + string.digits
_PASSWORD_LENGTH = 40
_MAX_PAGES = 20
_POLL_SECONDS = 3
_NOT_FOUND = frozenset({"UserNotFound", "UserGroupNotFound"})
_BUSY = frozenset({"InvalidUserState", "InvalidUserGroupState"})
# AWS's own default user can't be changed.
_BUILT_IN_USER = "default"
_PERMISSIONS_HINT = "Run the 'ElastiCache rotation' setup script for this role."

_EXISTING = {"user_mode": [USER_MODE_EXISTING]}
_CREATE = {"user_mode": [USER_MODE_CREATE]}


def _aws_owned(group_id: str) -> bool:
    """AWS's own groups, such as default.iam-user-group, can't be changed.
    Only their IDs have a dot."""
    return "." in group_id


def _new_password() -> str:
    return "".join(secrets.choice(_PASSWORD_ALPHABET) for _ in range(_PASSWORD_LENGTH))


def _encode_provider_id(account: str, region: str, user_id: str) -> str:
    # The suffix tells the passwords of one user apart.
    return f"{account}:{region}:{user_id}:{secrets.token_hex(4)}"


def _decode_provider_id(provider_credential_id: str) -> tuple[str, str, str]:
    parts = provider_credential_id.split(":")
    if len(parts) != 4 or not all(parts):
        raise ProviderConfigError(
            f"Malformed provider credential ID: {provider_credential_id!r}",
            user_message=(
                "This credential's ID isn't in the 'account:region:user ID' format. "
                "Change the user's passwords manually in AWS."
            ),
        )
    return parts[0], parts[1], parts[2]


def _creating(config: dict) -> bool:
    return config.get("user_mode") == USER_MODE_CREATE


def _user_id(config: dict) -> str:
    """As AWS stores it, in lower case."""
    return (config.get("new_user_id" if _creating(config) else "user_id") or "").lower()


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


def _signs_in_with_iam(user: dict) -> bool:
    return (user.get("Authentication") or {}).get("Type") == "iam"


def _still_applying(user_id: str) -> ProviderBusyError:
    return ProviderBusyError(
        f"ElastiCache user {user_id} is still applying a change",
        user_message=(
            f"ElastiCache is still applying a change to user '{user_id}'. Will retry."
        ),
    )


def _active_user(ec, user_id: str, timeout: float) -> dict | None:
    """The user once ElastiCache has applied its last change, which it must
    have before the next one."""
    deadline = time.monotonic() + timeout
    while True:
        user = _describe_user(ec, user_id)
        if user is None or user.get("Status") == "active":
            return user
        if time.monotonic() >= deadline:
            raise _still_applying(user_id)
        time.sleep(_POLL_SECONDS)


def _user_not_found(user_id: str, region: str) -> ProviderNotFound:
    return ProviderNotFound(
        f"ElastiCache user {user_id} not found in {region}",
        user_message=f"ElastiCache user '{user_id}' wasn't found in {region}.",
    )


def _user_group(ec, group_id: str) -> dict:
    groups = []
    try:
        groups = ec.describe_user_groups(UserGroupId=group_id).get("UserGroups")
    except ClientError as e:
        if error_code(e) != "UserGroupNotFound":
            raise
    if not groups:
        raise ProviderConfigError(
            f"ElastiCache user group {group_id} not found",
            user_message=f"ElastiCache user group '{group_id}' wasn't found.",
        )
    return groups[0]


def _check_username(ec, group: dict, user_name: str) -> None:
    """A group takes a username once. It can't say so while it's busy."""
    ids = group.get("UserIds")
    if not ids:
        return
    pages = ec.get_paginator("describe_users").paginate(
        Filters=[{"Name": "user-id", "Values": ids}]
    )
    if any(user.get("UserName") == user_name for page in pages for user in page["Users"]):
        raise ProviderConfigError(
            f"The user group already has a user named {user_name}",
            user_message=(
                f"The user group already has a user named '{user_name}'. Enter "
                "another username."
            ),
        )


def _join_group(ec, group_id: str, user_id: str) -> bool:
    """Put the user in the group. True once it's in: a busy group takes it later."""
    if user_id in (_user_group(ec, group_id).get("UserIds") or []):
        return True
    try:
        ec.modify_user_group(UserGroupId=group_id, UserIdsToAdd=[user_id])
    except ClientError as e:
        if error_code(e) not in _BUSY:
            raise
    return False


def _translate(error: Exception, action: str, subject: str):
    if error_code(error) in _BUSY:
        return _still_applying(subject)
    return translate_error(
        error,
        action,
        subject,
        not_found_codes=_NOT_FOUND,
        permissions_hint=_PERMISSIONS_HINT,
    )


class AWSElastiCacheProvider(CredentialProvider):
    id = "aws_elasticache"
    name = "AWS ElastiCache"
    key_name_prefix = "REDIS"
    credential_id_label = "Account:region:user ID:password ID"
    credential_provider = "aws"
    extra_credential_providers = ("aws_assume_role",)
    max_live_credentials = 2
    uses_live_values = True
    applies_slowly = True
    # A rotation is two changes, adding a password and then removing the old
    # one, and ElastiCache takes about 4 minutes to apply each.
    min_rotation_interval = timedelta(minutes=10)
    target_fields = ("user_id", "new_user_id", "new_user_name")
    busy_timeout_seconds = 10

    config_schema = [
        ConfigSchemaField(
            id="region",
            label="Region",
            required=True,
            default="us-east-1",
            choices=ELASTICACHE_REGIONS,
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
                USER_MODE_CREATE: "New user",
            },
            resource_type="elasticache_user",
            depends_on=["region"],
            picks={
                "field": "user_id",
                "value": USER_MODE_EXISTING,
                "new_fields": ["new_user_id", "new_user_name"],
            },
            help_url="https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Clusters.RBAC.html",
            help_text=(
                "Pick a Valkey or Redis OSS user with password authentication, or "
                "a new user that Phase creates and deletes with this rotating "
                "secret. The first rotation replaces an existing user's password."
            ),
        ),
        ConfigSchemaField(
            id="user_id",
            label="ElastiCache user",
            required=True,
            visible_when=_EXISTING,
        ),
        ConfigSchemaField(
            id="new_user_id",
            label="User ID",
            required=True,
            visible_when=_CREATE,
            help_text=(
                "Starts with a letter: letters, digits and hyphens, up to 40. AWS "
                "stores it in lower case."
            ),
        ),
        ConfigSchemaField(
            id="new_user_name",
            label="Username",
            required=True,
            visible_when=_CREATE,
            help_text="The name clients log in with.",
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
            help_text=(
                "Phase adds the user to this group, so caches using it accept the "
                "user. The user gets the group's engine."
            ),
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
        if user_id.lower() == _BUILT_IN_USER:
            raise ProviderConfigError(
                "The built-in default user can't be changed",
                user_message=(
                    "ElastiCache's built-in 'default' user can't be changed. Pick "
                    "another user."
                ),
            )
        if mode != USER_MODE_CREATE:
            return
        user_name = config.get("new_user_name")
        if not isinstance(user_name, str) or not _USER_NAME_RE.fullmatch(user_name):
            raise ProviderConfigError(
                f"Invalid username: {user_name!r}",
                user_message="Enter a username: letters, digits and . _ @ -.",
            )
        access_string = config.get("access_string")
        if not isinstance(access_string, str) or not access_string.strip():
            raise ProviderConfigError(
                "access_string is required",
                user_message="Enter the user's access string, such as 'on ~* +@all'.",
            )
        group_id = config.get("user_group_id")
        if not isinstance(group_id, str) or not group_id:
            raise ProviderConfigError(
                "user_group_id is required",
                user_message="Pick the user group to add the user to.",
            )
        if _aws_owned(group_id):
            raise ProviderConfigError(
                f"{group_id} is managed by AWS",
                user_message=(
                    f"AWS manages the user group '{group_id}', so users can't be "
                    "added to it. Pick another group."
                ),
            )

    @classmethod
    def validate_root_credentials(cls, root_creds: dict) -> bool:
        try:
            account_of(root_creds)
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
                        if user["UserId"] == _BUILT_IN_USER or auth == "iam":
                            continue
                        options.append(
                            ResourceOption(
                                id=user["UserId"],
                                name=user.get("UserName") or user["UserId"],
                                description=" · ".join(
                                    part
                                    for part in (user.get("Engine"), user.get("AccessString"))
                                    if part
                                ),
                            )
                        )
            else:
                pages = ec.get_paginator("describe_user_groups").paginate()
                for page in itertools.islice(pages, _MAX_PAGES):
                    for group in page.get("UserGroups") or []:
                        if _aws_owned(group["UserGroupId"]):
                            continue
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
        group_id = config.get("user_group_id") if _creating(config) else None
        password = _new_password()
        # The newest live password stays valid next to the new one.
        passwords = [*_passwords(live_values, 1), password]
        created = False
        try:
            ec = client(root_creds, "elasticache", region)
            group = _user_group(ec, group_id) if group_id else {}
            user = _active_user(ec, user_id, cls.busy_timeout_seconds)
            if user is None and group_id:
                _check_username(ec, group, config["new_user_name"])
                ec.create_user(
                    UserId=user_id,
                    UserName=config["new_user_name"],
                    Engine=group.get("Engine") or "valkey",
                    AccessString=config["access_string"],
                    AuthenticationMode={"Type": "password", "Passwords": [password]},
                    Tags=[{"Key": OWNER_TAG, "Value": caller_id}],
                )
                created = True
                user = _active_user(ec, user_id, cls.busy_timeout_seconds) or {}
            elif user is None:
                raise ProviderConfigError(
                    f"ElastiCache user {user_id} not found in {region}",
                    user_message=f"ElastiCache user '{user_id}' wasn't found in {region}.",
                )
            else:
                owner = _owner(ec, user)
                if owner and owner != caller_id:
                    raise owned_elsewhere("ElastiCache user", user_id)
                if group_id and owner != caller_id:
                    raise ProviderConfigError(
                        f"ElastiCache user {user_id} exists and wasn't created for this rotating secret",
                        user_message=(
                            f"An ElastiCache user '{user_id}' already exists. To rotate "
                            "its password, choose it as an existing user, or pick "
                            "another ID."
                        ),
                    )
                if _signs_in_with_iam(user):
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
            finished = not group_id or _join_group(ec, group_id, user_id)
            arn = user.get("ARN") or ""
            account = arn.split(":")[4] if arn.count(":") >= 5 else account_of(root_creds)
        except (ClientError, BotoCoreError) as e:
            raise _translate(e, "mint", user_id) from e

        return MintResult(
            provider_credential_id=_encode_provider_id(account, region, user_id),
            values={"username": user.get("UserName") or user_id, "password": password},
            metadata={
                "partition": ec.meta.partition,
                "account_id": account,
                "region": region,
                "user_id": user_id,
                "user_created": created,
                "previous_kept": len(passwords) - 1,
            },
            finished=finished,
        )

    @classmethod
    def revoke(
        cls,
        root_creds: dict,
        provider_credential_id: str,
        *,
        live_values: list[dict] | None = None,
    ) -> dict | None:
        account, region, user_id = _decode_provider_id(provider_credential_id)
        # Keep the passwords still in use. With none left, a password nobody
        # knows makes sure the revoked one stops working.
        kept = _passwords(live_values, 2)
        try:
            current = account_of(root_creds)
            if current != account:
                raise other_account(account, current)
            ec = client(root_creds, "elasticache", region)
            user = _active_user(ec, user_id, cls.busy_timeout_seconds)
            if user is None:
                raise _user_not_found(user_id, region)
            if _signs_in_with_iam(user):
                raise ProviderNotFound(
                    f"ElastiCache user {user_id} has no passwords",
                    user_message=(
                        f"ElastiCache user '{user_id}' signs in with IAM now, so "
                        "it has no passwords to remove."
                    ),
                )
            ec.modify_user(
                UserId=user_id,
                AuthenticationMode={
                    "Type": "password",
                    "Passwords": kept or [_new_password()],
                },
            )
        except (ClientError, BotoCoreError) as e:
            raise _translate(e, "revoke", user_id) from e
        return {"region": region, "user_id": user_id, "previous_kept": len(kept)}

    @classmethod
    def teardown(cls, root_creds: dict, config: dict, *, caller_id: str) -> dict | None:
        if not _creating(config):
            return None
        region = config.get("region")
        user_id = _user_id(config)
        try:
            ec = client(root_creds, "elasticache", region)
            user = _active_user(ec, user_id, cls.busy_timeout_seconds)
            if user is None or _owner(ec, user) != caller_id:
                return {"user_id": user_id, "deleted": False}
            for group_id in user.get("UserGroupIds") or []:
                try:
                    ec.modify_user_group(UserGroupId=group_id, UserIdsToRemove=[user_id])
                except ClientError as e:
                    if error_code(e) not in _NOT_FOUND:
                        raise
            _active_user(ec, user_id, cls.busy_timeout_seconds)
            ec.delete_user(UserId=user_id)
        except (ClientError, BotoCoreError) as e:
            error = _translate(e, "teardown", user_id)
            if isinstance(error, ProviderNotFound):
                return {"user_id": user_id, "deleted": False}
            raise error from e
        return {"user_id": user_id, "deleted": True}

    @classmethod
    def is_settled(cls, root_creds: dict, config: dict) -> bool:
        user_id = _user_id(config)
        try:
            ec = client(root_creds, "elasticache", config["region"])
            user = _describe_user(ec, user_id)
        except (ClientError, BotoCoreError) as e:
            raise _translate(e, "list", user_id) from e
        return user is None or user.get("Status") == "active"

    @classmethod
    def finish_mint(cls, root_creds: dict, config: dict) -> bool:
        if not _creating(config):
            return True
        user_id = _user_id(config)
        try:
            ec = client(root_creds, "elasticache", config["region"])
            return _join_group(ec, config["user_group_id"], user_id)
        except (ClientError, BotoCoreError) as e:
            if error_code(e) == "UserNotFound":
                raise _user_not_found(user_id, config["region"]) from e
            raise _translate(e, "mint", user_id) from e

    @classmethod
    def target(cls, config: dict) -> str | None:
        user_id = _user_id(config)
        return f"elasticache-user:{config.get('region')}:{user_id}" if user_id else None

    @classmethod
    def account(cls, root_creds: dict) -> str:
        try:
            return account_of(root_creds)
        except (ClientError, BotoCoreError) as e:
            raise _translate(e, "list", "") from e
