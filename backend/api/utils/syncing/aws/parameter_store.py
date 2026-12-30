import re

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from .auth import get_aws_sts_session

REGION_PATTERN = re.compile(r"^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$")
NAME_SEGMENT_PATTERN = re.compile(r"^[A-Za-z0-9_.-]+$")
_KMS_KEY_ID = (
    r"(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|mrk-[0-9a-f]{32})"
)
_KMS_ALIAS = r"alias/[A-Za-z0-9/_-]{1,250}"
KMS_KEY_PATTERN = re.compile(
    rf"^(?:{_KMS_KEY_ID}|{_KMS_ALIAS}"
    rf"|arn:aws[a-z-]*:kms:(?P<region>[a-z0-9-]+):\d{{12}}:(?:key/{_KMS_KEY_ID}|{_KMS_ALIAS}))$"
)
RESERVED_PREFIXES = ("aws", "ssm")
# A parameter name has at most 15 levels, and the key is the last one.
MAX_PATH_LEVELS = 14
MAX_PATH_LENGTH = 512
MAX_VALUE_BYTES = 8192

MANAGED_BY_TAG = "managed_by"
MANAGED_BY_VALUE = "phase"
SYNC_TAG = "phase_sync"
ORG_TAG = "phase_org"
CREATED_TAG = "phase_created"

BATCH_SIZE = 10
PAGE_SIZE = 50
MAX_REPORTED_ITEMS = 10
CREDENTIAL_ERROR_CODES = {
    "ExpiredTokenException",
    "InvalidClientTokenId",
    "InvalidSignatureException",
    "UnrecognizedClientException",
}
CLIENT_CONFIG = Config(retries={"mode": "adaptive", "max_attempts": 10})


def validate_region(value):
    region = str(value or "").strip()
    if not REGION_PATTERN.fullmatch(region):
        raise ValueError("Choose an AWS region, such as us-east-1.")
    return region


def validate_parameter_path(value):
    path = str(value or "").strip()
    segments = [segment for segment in path.split("/") if segment]
    if not segments:
        raise ValueError("Enter a parameter path, such as /my-service/production.")
    if not all(NAME_SEGMENT_PATTERN.fullmatch(segment) for segment in segments):
        raise ValueError(
            "A parameter path can only contain letters, numbers, periods, hyphens "
            "and underscores between its slashes."
        )
    if segments[0].lower().startswith(RESERVED_PREFIXES):
        raise ValueError(
            "AWS reserves parameter paths that begin with aws or ssm. Choose another path."
        )
    if len(segments) > MAX_PATH_LEVELS:
        raise ValueError(f"A parameter path can have at most {MAX_PATH_LEVELS} levels.")
    path = "/" + "/".join(segments)
    if len(path) > MAX_PATH_LENGTH:
        raise ValueError(
            f"A parameter path can be at most {MAX_PATH_LENGTH} characters long."
        )
    return path


def validate_kms_key_id(value, region):
    key = str(value or "").strip()
    if not key:
        return None
    match = KMS_KEY_PATTERN.fullmatch(key)
    if not match:
        raise ValueError(
            "Enter a KMS key ID, key ARN, alias name (alias/my-key) or alias ARN."
        )
    if match.group("region") and match.group("region") != region:
        raise ValueError(
            f"The KMS key must be in the same region as the parameters ({region})."
        )
    return key


def describe_destination(path, region):
    return f"Parameter Store {path} ({region})"


def describe_aws_error(error):
    if isinstance(error, ClientError):
        detail = error.response.get("Error", {})
        code = detail.get("Code", "Error")
        if error.operation_name == "AssumeRole":
            return (
                f"AWS didn't let Phase assume the role ({code}). Check the role's "
                "trust policy and External ID."
            )
        return f"{code}: {detail.get('Message', str(error))}"
    return str(error)


def ssm_client(credentials, region):
    if credentials.get("role_arn"):
        session = get_aws_sts_session(
            credentials["role_arn"], region, credentials.get("external_id")
        )
    elif credentials.get("access_key_id") and credentials.get("secret_access_key"):
        session = boto3.Session(
            aws_access_key_id=credentials["access_key_id"],
            aws_secret_access_key=credentials["secret_access_key"],
            region_name=region,
        )
    else:
        raise ValueError("These credentials can't be used with AWS Parameter Store.")
    return session.client("ssm", region_name=region, config=CLIENT_CONFIG)


def check_parameter_store_access(credentials, region):
    """Raises if the credentials can't list parameters in the region."""
    client = ssm_client(credentials, validate_region(region))
    client.describe_parameters(MaxResults=1)


def _error_code(error):
    if isinstance(error, ClientError):
        return error.response.get("Error", {}).get("Code", "")
    return ""


def _mentions_kms(error):
    return _error_code(error) == "InvalidKeyId" or "kms" in str(error).lower()


def _format_names(names):
    shown = ", ".join(names[:MAX_REPORTED_ITEMS])
    if len(names) > MAX_REPORTED_ITEMS:
        shown += f" and {len(names) - MAX_REPORTED_ITEMS} more"
    return shown


def _batches(items):
    items = list(items)
    for start in range(0, len(items), BATCH_SIZE):
        yield items[start : start + BATCH_SIZE]


def _plan(secrets, path, config_as_string):
    desired = {}
    empty, invalid, too_large = [], [], []
    for key, value, _comment, secret_type in secrets:
        name = f"{path}/{key}"
        if not NAME_SEGMENT_PATTERN.fullmatch(key):
            invalid.append(key)
        elif not value:
            empty.append(name)
        elif len(value.encode("utf-8")) > MAX_VALUE_BYTES:
            too_large.append(key)
        else:
            parameter_type = (
                "String"
                if config_as_string and secret_type == "config"
                else "SecureString"
            )
            desired[name] = (value, parameter_type)
    return desired, empty, invalid, too_large


def _preflight_message(invalid, too_large):
    lines = ["Nothing was synced."]
    if invalid:
        lines.append(
            "Parameter names can only contain letters, numbers, periods, hyphens "
            f"and underscores. Rename: {_format_names(invalid)}"
        )
    if too_large:
        lines.append(
            f"AWS caps a parameter value at 8 KB. Too large: {_format_names(too_large)}"
        )
    return "\n".join(lines)


def same_destination(options, other_options):
    """Whether two syncs' options write the same parameters, each <path>/<KEY>."""

    def destination(sync_options):
        path = str(sync_options.get("parameter_path") or "")
        return sync_options.get("region"), [segment for segment in path.split("/") if segment]

    return destination(options) == destination(other_options)


class _SyncRun:
    def __init__(self, client, sync_id, organisation_id, kms_key_id, owner_is_active):
        self.client = client
        self.sync_id = str(sync_id)
        self.organisation_id = str(organisation_id)
        self.tags = [
            {"Key": MANAGED_BY_TAG, "Value": MANAGED_BY_VALUE},
            {"Key": SYNC_TAG, "Value": self.sync_id},
            {"Key": ORG_TAG, "Value": self.organisation_id},
        ]
        self.kms_key_id = kms_key_id
        self._owner_is_active = owner_is_active
        self._owner_cache = {}
        self.created = 0
        self.updated = 0
        self.unchanged = 0
        self.deleted = 0
        self.released = 0
        self.errors = []

    def is_fatal(self, error):
        code = _error_code(error)
        if code in CREDENTIAL_ERROR_CODES or code == "ThrottlingException":
            return True
        if code in ("AccessDeniedException", "InvalidKeyId"):
            # With no key of its own, the sync leaves each parameter on its
            # current key, so a key error belongs to that parameter alone.
            return bool(self.kms_key_id) or not _mentions_kms(error)
        return False

    def describe(self, path, *tag_filters):
        paginator = self.client.get_paginator("describe_parameters")
        filters = [{"Key": "Path", "Option": "OneLevel", "Values": [path]}, *tag_filters]
        return {
            parameter["Name"]: parameter
            for page in paginator.paginate(
                ParameterFilters=filters, PaginationConfig={"PageSize": PAGE_SIZE}
            )
            for parameter in page.get("Parameters", [])
        }

    def _own_tag_filters(self):
        return [
            {"Key": f"tag:{MANAGED_BY_TAG}", "Values": [MANAGED_BY_VALUE]},
            {"Key": f"tag:{SYNC_TAG}", "Values": [self.sync_id]},
            {"Key": f"tag:{ORG_TAG}", "Values": [self.organisation_id]},
        ]

    def owned(self, path):
        return set(self.describe(path, *self._own_tag_filters()))

    def created_by_phase(self, path):
        return set(
            self.describe(path, *self._own_tag_filters(), {"Key": f"tag:{CREATED_TAG}"})
        )

    def _get_values(self, names):
        return self.client.get_parameters(Names=names, WithDecryption=True).get(
            "Parameters", []
        )

    def current_values(self, names):
        """Decrypted values of existing parameters, leaving out any the sync
        can't read so they get written."""
        values = {}
        for batch in _batches(names):
            try:
                parameters = self._get_values(batch)
            except ClientError as e:
                if _error_code(e) in CREDENTIAL_ERROR_CODES:
                    raise
                parameters = []
                for name in batch:
                    try:
                        parameters += self._get_values([name])
                    except ClientError as e:
                        if _error_code(e) in CREDENTIAL_ERROR_CODES:
                            raise
            for parameter in parameters:
                values[parameter["Name"]] = parameter.get("Value")
        return values

    def _tags(self, name):
        response = self.client.list_tags_for_resource(
            ResourceType="Parameter", ResourceId=name
        )
        return {tag["Key"]: tag["Value"] for tag in response.get("TagList", [])}

    def _foreign(self, tags):
        """Whether another organisation, or another sync of this one that still
        writes here, manages a parameter. A sync of this organisation gives its
        parameters up once it's deleted, or edited to write elsewhere."""
        org, owner = tags.get(ORG_TAG), tags.get(SYNC_TAG)
        if org is None and owner is None:
            return False
        if org != self.organisation_id:
            return True
        if owner is None or owner == self.sync_id:
            return False
        if self._owner_is_active is None:
            return True
        if owner not in self._owner_cache:
            self._owner_cache[owner] = bool(self._owner_is_active(owner))
        return self._owner_cache[owner]

    def _key_matches(self, existing, parameter_type):
        if parameter_type != "SecureString" or not self.kms_key_id:
            return True
        return existing.get("KeyId") == self.kms_key_id

    def _put(self, name, value, parameter_type, create):
        args = {"Name": name, "Value": value, "Type": parameter_type, "DataType": "text"}
        if parameter_type == "SecureString" and self.kms_key_id:
            args["KeyId"] = self.kms_key_id
        if create:
            # AWS takes tags only on a parameter's first version.
            args["Tags"] = [*self.tags, {"Key": CREATED_TAG, "Value": self.sync_id}]
        else:
            args["Overwrite"] = True
        return self.client.put_parameter(**args).get("Version")

    def push(self, name, value, parameter_type, existing, current_value, owned):
        if existing is None:
            try:
                self._put(name, value, parameter_type, create=True)
                self.created += 1
                return
            except ClientError as e:
                if _error_code(e) != "ParameterAlreadyExists":
                    raise
                existing, current_value, owned = {}, None, False

        if not owned and self._foreign(self._tags(name)):
            self.errors.append(f"{name}: managed by a different Phase sync, left unchanged")
            return

        tags = None if owned else self.tags
        if (
            existing.get("Type") == parameter_type
            and current_value == value
            and self._key_matches(existing, parameter_type)
        ):
            self.unchanged += 1
        else:
            version = self._put(name, value, parameter_type, create=False)
            self.updated += 1
            if version == 1:
                # Deleted since it was listed, so the overwrite created it untagged.
                tags = [*self.tags, {"Key": CREATED_TAG, "Value": self.sync_id}]
        if tags:
            self.client.add_tags_to_resource(
                ResourceType="Parameter", ResourceId=name, Tags=tags
            )

    def delete(self, names):
        for batch in _batches(sorted(names)):
            response = self.client.delete_parameters(Names=batch)
            self.deleted += len(response.get("DeletedParameters", []))

    def release(self, names):
        for name in sorted(names):
            self.client.remove_tags_from_resource(
                ResourceType="Parameter",
                ResourceId=name,
                TagKeys=[MANAGED_BY_TAG, SYNC_TAG, ORG_TAG],
            )
            self.released += 1

    def summary(self, destination):
        counts = [
            f"{self.created} created",
            f"{self.updated} updated",
            f"{self.unchanged} unchanged",
            f"{self.deleted} deleted",
        ]
        if self.released:
            counts.append(f"{self.released} released")
        return f"{destination}: {', '.join(counts)}."

    def error_lines(self):
        if not self.errors:
            return []
        lines = [f"{len(self.errors)} parameter(s) failed:"]
        lines.extend(f"- {error}" for error in self.errors[:MAX_REPORTED_ITEMS])
        if len(self.errors) > MAX_REPORTED_ITEMS:
            lines.append(f"- and {len(self.errors) - MAX_REPORTED_ITEMS} more")
        return lines

    def result(self, destination, notes=()):
        lines = [self.summary(destination), *notes, *self.error_lines()]
        return not self.errors, {"message": "\n".join(lines)}


def _fatal_message(destination, error, run, kms_key_id):
    lines = [f"{destination}: {describe_aws_error(error)}"]
    if kms_key_id and _mentions_kms(error):
        lines.append(
            f"Check that the credentials can use the KMS key {kms_key_id}: they need "
            "kms:Encrypt, kms:Decrypt and kms:GenerateDataKey, and the key policy "
            "must allow them."
        )
    if run and (run.created or run.updated or run.unchanged or run.deleted or run.released):
        lines.append(f"Stopped part-way. Before that, {run.summary('this sync')}")
    if run:
        lines.extend(run.error_lines())
    return "\n".join(lines)


def sync_aws_parameter_store(
    secrets,
    credentials,
    region,
    path,
    sync_id,
    kms_key_id=None,
    config_as_string=False,
    *,
    organisation_id,
    owner_is_active=None,
):
    """One parameter per Phase key, named <path>/<KEY>.

    When a key leaves Phase, its parameter is deleted if Phase created it, and
    released (its Phase tags removed) if Phase took it over.
    """
    try:
        region = validate_region(region)
        path = validate_parameter_path(path)
        kms_key_id = validate_kms_key_id(kms_key_id, region)
    except ValueError as e:
        return False, {"message": str(e)}

    destination = describe_destination(path, region)
    desired, empty, invalid, too_large = _plan(secrets, path, config_as_string)
    if invalid or too_large:
        return False, {"message": _preflight_message(invalid, too_large)}

    run = None
    try:
        client = ssm_client(credentials, region)
        run = _SyncRun(client, sync_id, organisation_id, kms_key_id, owner_is_active)
        existing = run.describe(path)
        owned = run.owned(path)
        values = run.current_values(name for name in desired if name in existing)

        for name, (value, parameter_type) in desired.items():
            try:
                run.push(
                    name,
                    value,
                    parameter_type,
                    existing.get(name),
                    values.get(name),
                    name in owned,
                )
            except ClientError as e:
                if run.is_fatal(e):
                    raise
                run.errors.append(f"{name}: {describe_aws_error(e)}")

        gone = owned - set(desired) - set(empty)
        if gone:
            created = run.created_by_phase(path) & gone
            run.delete(created)
            run.release(gone - created)
    except ValueError as e:
        return False, {"message": f"{destination}: {e}"}
    except (ClientError, BotoCoreError) as e:
        return False, {"message": _fatal_message(destination, e, run, kms_key_id)}

    notes = []
    if empty:
        notes.append(
            "AWS doesn't allow empty values, so these parameters were left as they "
            f"were: {_format_names(empty)}"
        )
    return run.result(destination, notes)
