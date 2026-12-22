"""AWS credential providers: IAM access keys, and SES SMTP credentials made from them."""

from __future__ import annotations

import base64
import hashlib
import hmac
import itertools
import json
import re
import time
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import (
    BotoCoreError,
    ClientError,
    NoCredentialsError,
    ParamValidationError,
    PartialCredentialsError,
)

from api.utils.syncing.aws.auth import get_aws_sts_session

from .base import (
    ConfigSchemaField,
    CredentialProvider,
    CredentialSchemaField,
    ExistingCredential,
    MintResult,
    OutputSchemaField,
    ResourceOption,
)
from .exceptions import (
    ProviderAuthError,
    ProviderConfigError,
    ProviderError,
    ProviderNotFound,
    ProviderTransientError,
)
from .sanitize import excerpt

_PROVIDER_ID_SEP = ":"

# CreateAccessKey's UserName pattern. It excludes ":", so provider IDs split cleanly.
_USER_NAME_RE = re.compile(r"[\w+=,.@-]{1,128}", re.ASCII)
_NEW_USER_NAME_RE = re.compile(r"[\w+=,.@-]{1,64}", re.ASCII)
_GROUP_NAME_RE = re.compile(r"[\w+=,.@-]{1,128}", re.ASCII)
_PATH_RE = re.compile(r"/(?:[\x21-\x7e]{1,510}/)?", re.ASCII)
_POLICY_ARN_RE = re.compile(r"arn:aws[a-z-]*:iam::(?:\d{12}|aws):policy/[\w+=,.@/-]{1,512}", re.ASCII)

USER_MODE_EXISTING = "existing"
USER_MODE_CREATE = "create"
# Marks the users Phase created, so teardown deletes only those.
OWNER_TAG = "phase-rotating-secret"
INLINE_POLICY_NAME = "phase-rotation"

_MAX_USER_PAGES = 50
_USERS_PAGE_SIZE = 1000

# Same budget as http.DEFAULT_TIMEOUT so a hung endpoint can't outlive the rotation job.
_BOTO_CONFIG = Config(
    connect_timeout=5,
    read_timeout=30,
    retries={"mode": "standard", "total_max_attempts": 2},
)
_READY_CONFIG = Config(
    connect_timeout=5, read_timeout=10, retries={"total_max_attempts": 1}
)

_AUTH_ERROR_CODES = frozenset(
    {
        "AccessDenied",
        "AccessDeniedException",
        "ExpiredToken",
        "ExpiredTokenException",
        "InvalidClientTokenId",
        "NotAuthorized",
        "SignatureDoesNotMatch",
        "UnrecognizedClientException",
    }
)

_TRANSIENT_ERROR_CODES = frozenset(
    {
        "ConcurrentModification",
        "EntityTemporarilyUnmodifiable",
        "InternalFailure",
        "RequestLimitExceeded",
        "ServiceFailure",
        "ServiceUnavailable",
        "Throttling",
        "ThrottlingException",
    }
)


def _encode_provider_id(account: str, user_name: str, access_key_id: str) -> str:
    return _PROVIDER_ID_SEP.join((account, user_name, access_key_id))


def _decode_provider_id(provider_credential_id: str) -> tuple[str, str, str]:
    parts = provider_credential_id.split(_PROVIDER_ID_SEP)
    if len(parts) != 3 or not all(parts):
        raise ProviderConfigError(
            f"Malformed provider credential ID: {provider_credential_id!r}",
            user_message=(
                "This credential's ID isn't in the 'account:IAM user:access key ID' "
                "format. Delete the access key manually in AWS."
            ),
        )
    account, user_name, access_key_id = parts
    return account, user_name, access_key_id


def _with_detail(summary: str, detail: str) -> str:
    return f"{summary}: {detail}" if detail else f"{summary}."


def error_code(error: Exception) -> str:
    if isinstance(error, ClientError):
        return str((error.response.get("Error") or {}).get("Code") or "")
    return ""


def _translate_error(
    error: Exception,
    action: str,
    subject: str = "",
    *,
    not_found_codes: frozenset[str] = frozenset({"NoSuchEntity"}),
    transient_codes: frozenset[str] = frozenset(),
    permissions_hint: str = "",
) -> ProviderError:
    """Map a boto3 error raised during `action` (assume_role, list, mint, revoke or teardown)."""
    if isinstance(error, ClientError):
        details = error.response.get("Error") or {}
        code = str(details.get("Code") or "Unknown")
        aws_message = excerpt(str(details.get("Message") or "")).strip()[:300]
        status = (error.response.get("ResponseMetadata") or {}).get("HTTPStatusCode")
        message = f"AWS {error.operation_name} failed: {code}"
        raw = {"error_code": code, "operation": error.operation_name}

        if (
            code in _TRANSIENT_ERROR_CODES
            or code in transient_codes
            or (status or 0) >= 500
        ):
            return ProviderTransientError(
                message,
                user_message=_with_detail(
                    f"AWS is busy or unavailable ({code}). Will retry", aws_message
                ),
                raw=raw,
            )
        if code == "RequestExpired" or aws_message.startswith(
            ("Signature expired", "Signature not yet current")
        ):
            return ProviderTransientError(
                message,
                user_message=(
                    "AWS rejected the request because the clock of this Phase "
                    "instance is wrong. Will retry."
                ),
                raw=raw,
            )
        if action == "assume_role":
            return ProviderAuthError(
                message,
                user_message=_with_detail(
                    f"Phase couldn't assume the IAM role ({code})", aws_message
                ),
                raw=raw,
            )
        if code in _AUTH_ERROR_CODES:
            denied = _with_detail(f"AWS denied the request ({code})", aws_message)
            return ProviderAuthError(
                message,
                user_message=f"{denied} {permissions_hint}".strip(),
                raw=raw,
            )
        if action == "mint" and code == "LimitExceeded":
            # Also seen briefly after Phase deletes a key, so it retries.
            return ProviderTransientError(
                message,
                user_message=(
                    f"IAM user '{subject}' already has 2 access keys, the AWS "
                    "limit. Delete one that isn't in use."
                ),
                raw=raw,
            )
        if code in not_found_codes:
            if action in ("revoke", "teardown"):
                return ProviderNotFound(
                    message,
                    user_message=_with_detail("Not found in AWS", aws_message),
                    raw=raw,
                )
            return ProviderConfigError(
                message,
                user_message=_with_detail(f"'{subject}' wasn't found in AWS", aws_message),
                raw=raw,
            )
        return ProviderConfigError(
            message,
            user_message=_with_detail(f"AWS returned an error ({code})", aws_message),
            raw=raw,
        )

    message = f"AWS {action} failed: {error.__class__.__name__}"
    raw = {"error_class": error.__class__.__name__}
    if isinstance(error, (NoCredentialsError, PartialCredentialsError)):
        return ProviderAuthError(
            message,
            user_message=(
                "This Phase instance has no AWS credentials to assume the role with."
                if action == "assume_role"
                else "The AWS credentials are missing or incomplete."
            ),
            raw=raw,
        )
    if isinstance(error, ParamValidationError):
        # Rejected client-side, so retrying can't help.
        if action == "assume_role":
            return ProviderAuthError(
                message,
                user_message="The role ARN or external ID in these credentials is invalid.",
                raw=raw,
            )
        return ProviderConfigError(
            message, user_message="AWS rejected the request parameters.", raw=raw
        )
    return ProviderTransientError(
        message, user_message="Could not reach AWS. Will retry.", raw=raw
    )


def _session(root_creds: dict, region: str | None = None) -> boto3.Session:
    """Session for stored `aws` (access key) or `aws_assume_role` credentials."""
    region = region or root_creds.get("region") or None
    if root_creds.get("role_arn"):
        try:
            return get_aws_sts_session(
                root_creds["role_arn"], region, root_creds.get("external_id") or None
            )
        except (ClientError, BotoCoreError) as e:
            raise _translate_error(e, "assume_role") from e
    if not root_creds.get("access_key_id") or not root_creds.get("secret_access_key"):
        raise ProviderAuthError(
            "AWS root credentials have no role ARN or access key pair",
            user_message=(
                "These AWS credentials are missing the access key ID or secret "
                "access key."
            ),
        )
    return boto3.Session(
        aws_access_key_id=root_creds["access_key_id"],
        aws_secret_access_key=root_creds["secret_access_key"],
        region_name=region,
    )


def _client(root_creds: dict, service: str, region: str | None = None):
    return _session(root_creds, region).client(service, config=_BOTO_CONFIG)


def _call_summary(operation: str, response: Any) -> dict:
    meta = (response or {}).get("ResponseMetadata") or {}
    return {
        "operation": operation,
        "status": meta.get("HTTPStatusCode"),
        "request_id": meta.get("RequestId"),
    }


def _as_list(value) -> list[str]:
    if isinstance(value, str):
        return [part.strip() for part in value.split(",") if part.strip()]
    if isinstance(value, list):
        return [str(part).strip() for part in value if str(part).strip()]
    return []


def _inline_policy(value) -> dict | None:
    if value in (None, "", {}):
        return None
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError as e:
            raise ProviderConfigError(
                "inline_policy is not valid JSON",
                user_message="The inline policy isn't valid JSON.",
            ) from e
    if not isinstance(value, dict) or "Statement" not in value:
        raise ProviderConfigError(
            "inline_policy must be a policy document",
            user_message="The inline policy must be an IAM policy document with a Statement.",
        )
    return value


def creating_user(config: dict) -> bool:
    return config.get("user_mode") == USER_MODE_CREATE


def iam_user_name(config: dict) -> str:
    return config["new_user_name"] if creating_user(config) else config["user_name"]


def ses_smtp_password(secret_access_key: str, region: str) -> str:
    """The SES SMTP password for an access key, as AWS documents it: a SigV4
    signing key for "SendRawEmail", with a version byte in front."""

    def sign(key: bytes, message: str) -> bytes:
        return hmac.new(key, message.encode("utf-8"), hashlib.sha256).digest()

    signature = sign(("AWS4" + secret_access_key).encode("utf-8"), "11111111")
    for part in (region, "ses", "aws4_request", "SendRawEmail"):
        signature = sign(signature, part)
    return base64.b64encode(bytes([0x04]) + signature).decode("utf-8")


def _validate_iam_user_config(config: dict) -> None:
    mode = config.get("user_mode") or USER_MODE_EXISTING
    if mode not in (USER_MODE_EXISTING, USER_MODE_CREATE):
        raise ProviderConfigError(
            f"Unknown user_mode: {mode!r}",
            user_message="Choose an existing IAM user or a new one.",
        )
    field = "new_user_name" if mode == USER_MODE_CREATE else "user_name"
    user_name = config.get(field)
    if not user_name or not isinstance(user_name, str):
        raise ProviderConfigError(
            f"{field} is required and must be a string",
            user_message=(
                "Enter a name for the new IAM user."
                if mode == USER_MODE_CREATE
                else "Pick the IAM user whose access keys Phase rotates."
            ),
        )
    pattern = _NEW_USER_NAME_RE if mode == USER_MODE_CREATE else _USER_NAME_RE
    if not pattern.fullmatch(user_name):
        raise ProviderConfigError(
            f"Invalid IAM user name: {user_name!r}",
            user_message=(
                "IAM user names can only contain letters, digits and the "
                "characters _+=,.@- (up to 64)."
            ),
        )
    if mode != USER_MODE_CREATE:
        return
    path = config.get("user_path") or "/"
    if not isinstance(path, str) or not _PATH_RE.fullmatch(path):
        raise ProviderConfigError(
            f"Invalid IAM path: {path!r}",
            user_message="An IAM path starts and ends with /, such as /phase/.",
        )
    for arn in [*_as_list(config.get("policy_arns")), config.get("permissions_boundary_arn")]:
        if arn and not _POLICY_ARN_RE.fullmatch(arn):
            raise ProviderConfigError(
                f"Invalid policy ARN: {arn!r}",
                user_message=f"'{arn}' isn't an IAM policy ARN.",
            )
    for group in _as_list(config.get("group_names")):
        if not _GROUP_NAME_RE.fullmatch(group):
            raise ProviderConfigError(
                f"Invalid IAM group name: {group!r}",
                user_message=f"'{group}' isn't a valid IAM group name.",
            )
    _inline_policy(config.get("inline_policy"))


def _owner(iam, user_name: str) -> str | None:
    tags = iam.list_user_tags(UserName=user_name).get("Tags") or []
    return next((t.get("Value") for t in tags if t.get("Key") == OWNER_TAG), None)


def owned_elsewhere(kind: str, name: str) -> ProviderConfigError:
    return ProviderConfigError(
        f"{kind} {name} belongs to another rotating secret",
        user_message=f"{kind} '{name}' belongs to another Phase rotating secret. Pick another one.",
    )


def account_of(root_creds: dict) -> str:
    return _client(root_creds, "sts").get_caller_identity()["Account"]


def other_account(account: str, current: str) -> ProviderConfigError:
    return ProviderConfigError(
        f"Credential belongs to AWS account {account}, root credentials are for {current}",
        user_message=(
            f"This was made in AWS account {account}, but the service credentials are "
            f"now for account {current}. Switch back to credentials for {account}."
        ),
    )


def ensure_iam_user(iam, config: dict, caller_id: str) -> dict:
    """Create the user Phase manages for this rotating secret, unless it
    already did. A user someone else made is never taken over."""
    user_name = config["new_user_name"]
    try:
        iam.get_user(UserName=user_name)
    except ClientError as e:
        if error_code(e) != "NoSuchEntity":
            raise
    else:
        owner = _owner(iam, user_name)
        if owner and owner != caller_id:
            raise owned_elsewhere("IAM user", user_name)
        if owner != caller_id:
            raise ProviderConfigError(
                f"IAM user {user_name} exists and wasn't created for this rotating secret",
                user_message=(
                    f"An IAM user named '{user_name}' already exists. To rotate its "
                    "keys, choose it as an existing IAM user, or pick another name."
                ),
            )
        return {"user_name": user_name, "created": False}

    params = {
        "UserName": user_name,
        "Path": config.get("user_path") or "/",
        "Tags": [{"Key": OWNER_TAG, "Value": caller_id}],
    }
    if config.get("permissions_boundary_arn"):
        params["PermissionsBoundary"] = config["permissions_boundary_arn"]
    iam.create_user(**params)
    try:
        for arn in _as_list(config.get("policy_arns")):
            iam.attach_user_policy(UserName=user_name, PolicyArn=arn)
        policy = _inline_policy(config.get("inline_policy"))
        if policy:
            iam.put_user_policy(
                UserName=user_name,
                PolicyName=INLINE_POLICY_NAME,
                PolicyDocument=json.dumps(policy),
            )
        for group in _as_list(config.get("group_names")):
            iam.add_user_to_group(GroupName=group, UserName=user_name)
    except (ClientError, BotoCoreError):
        # So the next attempt starts again from a clean slate.
        try:
            delete_iam_user(iam, user_name)
        except (ClientError, BotoCoreError):
            pass
        raise
    return {"user_name": user_name, "created": True}


def _existing_key(iam, provider_credential_id: str, key: dict) -> ExistingCredential:
    try:
        used = iam.get_access_key_last_used(AccessKeyId=key["AccessKeyId"])[
            "AccessKeyLastUsed"
        ]
    except (ClientError, BotoCoreError):
        used = None
    last_used_at = (used or {}).get("LastUsedDate")
    return ExistingCredential(
        id=provider_credential_id,
        name=key["AccessKeyId"],
        is_active=key.get("Status") == "Active",
        created_at=key.get("CreateDate"),
        last_used_at=last_used_at,
        last_used_by=(
            f"{used.get('ServiceName')} in {used.get('Region')}" if last_used_at else ""
        ),
        last_use_known=used is not None,
        metadata={"partition": iam.meta.partition},
    )


def delete_iam_user(iam, user_name: str) -> None:
    """Delete a user and everything that would stop DeleteUser."""
    for key in iam.list_access_keys(UserName=user_name).get("AccessKeyMetadata") or []:
        iam.delete_access_key(UserName=user_name, AccessKeyId=key["AccessKeyId"])
    for policy in iam.list_attached_user_policies(UserName=user_name).get("AttachedPolicies") or []:
        iam.detach_user_policy(UserName=user_name, PolicyArn=policy["PolicyArn"])
    for name in iam.list_user_policies(UserName=user_name).get("PolicyNames") or []:
        iam.delete_user_policy(UserName=user_name, PolicyName=name)
    for group in iam.list_groups_for_user(UserName=user_name).get("Groups") or []:
        iam.remove_user_from_group(UserName=user_name, GroupName=group["GroupName"])
    try:
        iam.delete_login_profile(UserName=user_name)
    except ClientError as e:
        if error_code(e) != "NoSuchEntity":
            raise
    iam.delete_user(UserName=user_name)


def wait_until_usable(access_key_id: str, secret_access_key: str, region: str | None, timeout: float) -> bool:
    """Whether a new access key signs requests yet. IAM can take a few
    seconds to accept one."""
    sts = boto3.client(
        "sts",
        aws_access_key_id=access_key_id,
        aws_secret_access_key=secret_access_key,
        region_name=region or "us-east-1",
        config=_READY_CONFIG,
    )
    deadline = time.monotonic() + timeout
    while True:
        try:
            sts.get_caller_identity()
            return True
        except (ClientError, BotoCoreError):
            if time.monotonic() >= deadline:
                return False
            time.sleep(2)


_USER_MODE_FIELD = ConfigSchemaField(
    id="user_mode",
    label="IAM user",
    required=True,
    default=USER_MODE_EXISTING,
    choices=[USER_MODE_EXISTING, USER_MODE_CREATE],
    choice_labels={
        USER_MODE_EXISTING: "An existing IAM user",
        USER_MODE_CREATE: "New IAM user",
    },
    resource_type="iam_user",
    picks={
        "field": "user_name",
        "value": USER_MODE_EXISTING,
        "new_fields": ["new_user_name"],
    },
    help_url="https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html",
    help_text=(
        "Pick the user whose access keys Phase rotates, or a new user that Phase "
        "creates and deletes with this rotating secret. AWS allows 2 keys per "
        "user and Phase uses both, so the user shouldn't keep keys of its own."
    ),
)
_EXISTING = {"user_mode": [USER_MODE_EXISTING]}
_CREATE = {"user_mode": [USER_MODE_CREATE]}


def iam_user_fields(default_inline_policy: dict | None = None) -> list[ConfigSchemaField]:
    return [
        _USER_MODE_FIELD,
        ConfigSchemaField(
            id="user_name",
            label="IAM user",
            required=True,
            visible_when=_EXISTING,
        ),
        ConfigSchemaField(
            id="new_user_name",
            label="New user name",
            required=True,
            visible_when=_CREATE,
            help_text="Up to 64 letters, digits and _+=,.@-.",
        ),
        ConfigSchemaField(
            id="user_path",
            label="Path",
            required=False,
            default="/",
            visible_when=_CREATE,
        ),
        ConfigSchemaField(
            id="policy_arns",
            label="Managed policy ARNs",
            required=False,
            field_type="list",
            visible_when=_CREATE,
            help_text="Comma-separated, e.g. arn:aws:iam::aws:policy/ReadOnlyAccess.",
        ),
        ConfigSchemaField(
            id="inline_policy",
            label="Inline policy",
            required=False,
            field_type="json",
            default=default_inline_policy,
            visible_when=_CREATE,
            help_text="An IAM policy document for the user.",
        ),
        ConfigSchemaField(
            id="group_names",
            label="Groups",
            required=False,
            field_type="list",
            resource_type="iam_group",
            visible_when=_CREATE,
        ),
        ConfigSchemaField(
            id="permissions_boundary_arn",
            label="Permissions boundary ARN",
            required=False,
            visible_when=_CREATE,
            help_text="Caps what the user can do, whatever its policies say.",
        ),
    ]


class AWSProvider(CredentialProvider):
    id = "aws"
    name = "AWS IAM"
    key_name_prefix = "AWS"
    credential_id_label = "Account:IAM user:access key ID"
    extra_credential_providers = ("aws_assume_role",)
    max_live_credentials = 2
    target_fields = ("user_name", "new_user_name")
    ready_timeout_seconds = 20
    permissions_hint = "Run the 'IAM and SES rotation' setup script for this role."

    credential_schema = [
        CredentialSchemaField(
            id="access_key_id",
            label="Access Key ID",
            required=True,
            help_text=(
                "Access key of the IAM identity that rotates the user's keys. "
                "Saved AWS assume-role credentials work too."
            ),
        ),
        CredentialSchemaField(
            id="secret_access_key",
            label="Secret Access Key",
            required=True,
            masked=True,
            help_text="Secret access key for the access key ID above.",
        ),
        CredentialSchemaField(
            id="region",
            label="Region",
            required=True,
            help_text=(
                "IAM is global, but the region selects the AWS partition, for "
                "example China or GovCloud."
            ),
        ),
    ]

    config_schema = iam_user_fields()

    output_schema = [
        OutputSchemaField(
            id="access_key_id",
            label="Access Key ID",
            masked=False,
            help_text="The IAM access key ID.",
        ),
        OutputSchemaField(
            id="secret_access_key",
            label="Secret Access Key",
            masked=True,
            help_text="The secret access key that signs requests as the IAM user.",
        ),
    ]

    @classmethod
    def validate_config(cls, config: dict) -> None:
        _validate_iam_user_config(config)

    @classmethod
    def validate_root_credentials(cls, root_creds: dict) -> bool:
        try:
            _client(root_creds, "sts").get_caller_identity()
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
        if resource_type not in ("iam_user", "iam_group"):
            return super().list_resources(root_creds, resource_type, config)
        operation, key, name_key = (
            ("list_users", "Users", "UserName")
            if resource_type == "iam_user"
            else ("list_groups", "Groups", "GroupName")
        )
        options: list[ResourceOption] = []
        try:
            pages = (
                _client(root_creds, "iam")
                .get_paginator(operation)
                .paginate(PaginationConfig={"PageSize": _USERS_PAGE_SIZE})
            )
            # Hard ceiling on pagination so a misbehaving server can't loop forever.
            for page in itertools.islice(pages, _MAX_USER_PAGES):
                for item in page.get(key) or []:
                    name = item.get(name_key)
                    if name:
                        options.append(
                            ResourceOption(
                                id=name, name=name, description=item.get("Path") or ""
                            )
                        )
        except (ClientError, BotoCoreError) as e:
            raise _translate_error(e, "list", permissions_hint=cls.permissions_hint) from e
        return options

    @classmethod
    def mint(
        cls,
        root_creds: dict,
        config: dict,
        *,
        caller_id: str,
    ) -> MintResult:
        user_name = iam_user_name(config)
        created = None
        try:
            iam = _client(root_creds, "iam")
            account = account_of(root_creds)
            if creating_user(config):
                created = ensure_iam_user(iam, config, caller_id)
            else:
                owner = _owner(iam, user_name)
                if owner and owner != caller_id:
                    raise owned_elsewhere("IAM user", user_name)
            response = iam.create_access_key(UserName=user_name)
        except (ClientError, BotoCoreError) as e:
            if created and created["created"]:
                try:
                    delete_iam_user(iam, user_name)
                except (ClientError, BotoCoreError):
                    pass
            raise _translate_error(
                e, "mint", user_name, permissions_hint=cls.permissions_hint
            ) from e

        access_key = response.get("AccessKey") if isinstance(response, dict) else None
        if (
            not isinstance(access_key, dict)
            or not access_key.get("AccessKeyId")
            or not access_key.get("SecretAccessKey")
        ):
            raise ProviderConfigError(
                "Unexpected AWS CreateAccessKey response",
                user_message=(
                    "AWS returned an unexpected response shape when creating the "
                    "access key."
                ),
            )

        access_key_id = access_key["AccessKeyId"]
        key_user_name = access_key.get("UserName") or user_name
        create_date = access_key.get("CreateDate")
        usable = wait_until_usable(
            access_key_id,
            access_key["SecretAccessKey"],
            root_creds.get("region"),
            cls.ready_timeout_seconds,
        )
        return MintResult(
            provider_credential_id=_encode_provider_id(
                account, key_user_name, access_key_id
            ),
            values={
                "access_key_id": access_key_id,
                "secret_access_key": access_key["SecretAccessKey"],
            },
            metadata={
                "partition": iam.meta.partition,
                "account_id": account,
                "user_name": key_user_name,
                "user_created": bool(created and created["created"]),
                "status": access_key.get("Status"),
                "usable_when_published": usable,
                "create_date": (
                    create_date.isoformat()
                    if hasattr(create_date, "isoformat")
                    else create_date
                ),
            },
        )

    @classmethod
    def existing_credentials(
        cls, root_creds: dict, config: dict, *, caller_id: str = ""
    ) -> list[ExistingCredential]:
        user_name = iam_user_name(config)
        try:
            iam = _client(root_creds, "iam")
            owner = _owner(iam, user_name)
            if owner and owner != caller_id:
                raise owned_elsewhere("IAM user", user_name)
            if creating_user(config) and not owner:
                # Someone else's user, which mint() won't touch.
                return []
            keys = iam.list_access_keys(UserName=user_name).get("AccessKeyMetadata") or []
            account = account_of(root_creds) if keys else ""
        except (ClientError, BotoCoreError) as e:
            if error_code(e) == "NoSuchEntity":
                return []
            raise _translate_error(
                e, "list", user_name, permissions_hint=cls.permissions_hint
            ) from e
        if root_creds.get("access_key_id") in [key["AccessKeyId"] for key in keys]:
            raise ProviderConfigError(
                f"The root credentials are an access key of {user_name}",
                user_message=(
                    f"Phase's service credentials are an access key of '{user_name}', "
                    "so Phase can't rotate that user's keys. Pick another user, or use "
                    "a role as the service credentials."
                ),
            )
        return [
            _existing_key(iam, _encode_provider_id(account, user_name, key["AccessKeyId"]), key)
            for key in keys
        ]

    @classmethod
    def revoke(cls, root_creds: dict, provider_credential_id: str) -> dict | None:
        account, user_name, access_key_id = _decode_provider_id(provider_credential_id)
        try:
            response = _client(root_creds, "iam").delete_access_key(
                UserName=user_name, AccessKeyId=access_key_id
            )
        except (ClientError, BotoCoreError) as e:
            error = _translate_error(
                e, "revoke", user_name, permissions_hint=cls.permissions_hint
            )
            if isinstance(error, ProviderNotFound):
                # Not found in this account says nothing about the one it was made in.
                try:
                    current = account_of(root_creds)
                except (ClientError, BotoCoreError) as sts_error:
                    raise _translate_error(sts_error, "revoke", user_name) from sts_error
                if current != account:
                    raise other_account(account, current) from e
            raise error from e
        return {
            "user_name": user_name,
            "call": _call_summary("DeleteAccessKey", response),
        }

    @classmethod
    def teardown(cls, root_creds: dict, config: dict, *, caller_id: str) -> dict | None:
        if not creating_user(config):
            return None
        user_name = config.get("new_user_name") or ""
        try:
            iam = _client(root_creds, "iam")
            if _owner(iam, user_name) != caller_id:
                return {"user_name": user_name, "deleted": False}
            delete_iam_user(iam, user_name)
        except (ClientError, BotoCoreError) as e:
            error = _translate_error(
                e, "teardown", user_name, permissions_hint=cls.permissions_hint
            )
            if isinstance(error, ProviderNotFound):
                return {"user_name": user_name, "deleted": False}
            raise error from e
        return {"user_name": user_name, "deleted": True}

    @classmethod
    def target(cls, config: dict) -> str | None:
        name = config.get("new_user_name" if creating_user(config) else "user_name")
        # IAM doesn't tell names apart by case.
        return f"iam-user:{name.lower()}" if name else None

    @classmethod
    def account(cls, root_creds: dict) -> str:
        try:
            return account_of(root_creds)
        except (ClientError, BotoCoreError) as e:
            raise _translate_error(e, "list") from e


# Regions with an SES SMTP endpoint.
SES_SMTP_REGIONS = [
    "us-east-1",
    "us-east-2",
    "us-west-1",
    "us-west-2",
    "ca-central-1",
    "sa-east-1",
    "eu-central-1",
    "eu-north-1",
    "eu-west-1",
    "eu-west-2",
    "eu-west-3",
    "ap-south-1",
    "ap-northeast-1",
    "ap-northeast-2",
    "ap-northeast-3",
    "ap-southeast-1",
    "ap-southeast-2",
    "us-gov-east-1",
    "us-gov-west-1",
]

_SES_POLICY = {
    "Version": "2012-10-17",
    "Statement": [
        {"Effect": "Allow", "Action": "ses:SendRawEmail", "Resource": "*"}
    ],
}


class AWSSESSMTPProvider(AWSProvider):
    id = "aws_ses_smtp"
    name = "AWS SES SMTP"
    key_name_prefix = "SES"
    credential_provider = "aws"

    config_schema = [
        ConfigSchemaField(
            id="ses_region",
            label="SES region",
            required=True,
            default="us-east-1",
            choices=SES_SMTP_REGIONS,
            help_url="https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html",
            help_text=(
                "The region you send email through. An SMTP password only works "
                "in the region it was made for."
            ),
        ),
        *iam_user_fields(default_inline_policy=_SES_POLICY),
    ]

    output_schema = [
        OutputSchemaField(
            id="smtp_username",
            label="SMTP username",
            masked=False,
            help_text="The IAM access key ID.",
        ),
        OutputSchemaField(
            id="smtp_password",
            label="SMTP password",
            masked=True,
            help_text="Made from the secret access key for the SES region.",
        ),
        OutputSchemaField(
            id="smtp_host",
            label="SMTP host",
            masked=False,
            help_text="The SES SMTP endpoint for the region. Use port 587 with STARTTLS.",
        ),
    ]

    @classmethod
    def validate_config(cls, config: dict) -> None:
        region = config.get("ses_region")
        if region not in SES_SMTP_REGIONS:
            raise ProviderConfigError(
                f"Invalid SES region: {region!r}",
                user_message="Pick a region where SES offers SMTP, such as eu-central-1.",
            )
        super().validate_config(config)

    @classmethod
    def mint(
        cls,
        root_creds: dict,
        config: dict,
        *,
        caller_id: str,
    ) -> MintResult:
        result = super().mint(root_creds, config, caller_id=caller_id)
        region = config["ses_region"]
        result.values = {
            "smtp_username": result.values["access_key_id"],
            "smtp_password": ses_smtp_password(result.values["secret_access_key"], region),
            "smtp_host": f"email-smtp.{region}.amazonaws.com",
        }
        result.metadata["ses_region"] = region
        return result
