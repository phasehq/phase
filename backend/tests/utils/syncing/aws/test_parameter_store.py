from unittest.mock import MagicMock, patch

import pytest
from botocore.exceptions import ClientError

from api.utils.syncing.aws import parameter_store
from api.utils.syncing.aws.parameter_store import (
    sync_aws_parameter_store,
    validate_kms_key_id,
    validate_parameter_path,
)

SYNC = "sync-1"
ORG = "org-1"
PATH = "/my-service/dev"
CREDENTIALS = {"role_arn": "arn:aws:iam::123456789012:role/phase", "external_id": "x"}


def _error(code, message="nope"):
    return ClientError({"Error": {"Code": code, "Message": message}}, "Op")


class FakeSSM:
    """Parameter Store, as far as the sync uses it and as it behaved in a real
    account."""

    def __init__(self):
        self.parameters = {}
        self.writes = []
        self.denied = set()
        self.broken_keys = set()

    def add(self, name, value, type="SecureString", key="alias/aws/ssm", tags=None):
        self.parameters[name] = {
            "Value": value,
            "Type": type,
            "KeyId": key if type == "SecureString" else None,
            "Tags": dict(tags or {}),
            "Version": self.parameters.get(name, {}).get("Version", 0) + 1,
        }

    def tags_for(self, sync, org=ORG, created=False):
        tags = {"managed_by": "phase", "phase_sync": sync, "phase_org": org}
        if created:
            tags["phase_created"] = sync
        return tags

    def _check_key(self, parameter):
        if parameter.get("KeyId") in self.broken_keys:
            raise _error("InvalidKeyId", "The KMS key is disabled")

    def get_paginator(self, operation):
        assert operation == "describe_parameters"
        fake = self

        class Paginator:
            def paginate(self, ParameterFilters, PaginationConfig):
                path = next(f["Values"][0] for f in ParameterFilters if f["Key"] == "Path")
                found = []
                for name, parameter in sorted(fake.parameters.items()):
                    if name.rsplit("/", 1)[0] != path:
                        continue
                    tags = parameter["Tags"]
                    if any(
                        tags.get(f["Key"][4:]) is None
                        or ("Values" in f and tags[f["Key"][4:]] not in f["Values"])
                        for f in ParameterFilters
                        if f["Key"].startswith("tag:")
                    ):
                        continue
                    meta = {"Name": name, "Type": parameter["Type"]}
                    if parameter["KeyId"]:
                        meta["KeyId"] = parameter["KeyId"]
                    found.append(meta)
                return [{"Parameters": found}]

        return Paginator()

    def get_parameters(self, Names, WithDecryption):
        assert WithDecryption and len(Names) <= 10
        for name in Names:
            if name in self.parameters:
                self._check_key(self.parameters[name])
        return {
            "Parameters": [
                {"Name": name, "Value": self.parameters[name]["Value"]}
                for name in Names
                if name in self.parameters
            ]
        }

    def put_parameter(self, Name, Value, Type, DataType, KeyId=None, Overwrite=False, Tags=None):
        if Name in self.denied:
            raise _error("AccessDeniedException")
        if Name in self.parameters and not Overwrite:
            raise _error("ParameterAlreadyExists")
        assert Value and not (Tags and Overwrite)
        current = self.parameters.get(Name, {})
        if Type == "SecureString" and not KeyId:
            self._check_key(current)
        tags = current.get("Tags", {})
        tags.update({tag["Key"]: tag["Value"] for tag in Tags or []})
        # An overwrite that names no key keeps the parameter's current one.
        self.add(Name, Value, Type, KeyId or current.get("KeyId") or "alias/aws/ssm", tags)
        self.writes.append(Name)
        return {"Version": self.parameters[Name]["Version"]}

    def list_tags_for_resource(self, ResourceType, ResourceId):
        tags = self.parameters[ResourceId]["Tags"]
        return {"TagList": [{"Key": k, "Value": v} for k, v in tags.items()]}

    def add_tags_to_resource(self, ResourceType, ResourceId, Tags):
        self.parameters[ResourceId]["Tags"].update({t["Key"]: t["Value"] for t in Tags})

    def remove_tags_from_resource(self, ResourceType, ResourceId, TagKeys):
        for key in TagKeys:
            self.parameters[ResourceId]["Tags"].pop(key, None)

    def delete_parameters(self, Names):
        assert len(Names) <= 10
        deleted = [name for name in Names if self.parameters.pop(name, None)]
        return {"DeletedParameters": deleted}


@pytest.fixture
def ssm():
    fake = FakeSSM()
    with patch.object(parameter_store, "ssm_client", return_value=fake):
        yield fake


def _sync(secrets, kms_key_id=None, config_as_string=False, owner_is_active=None):
    return sync_aws_parameter_store(
        [(key, value, "", type) for key, value, type in secrets],
        CREDENTIALS,
        "us-east-1",
        PATH,
        SYNC,
        kms_key_id,
        config_as_string,
        organisation_id=ORG,
        owner_is_active=owner_is_active,
    )


def test_each_key_becomes_a_tagged_parameter(ssm):
    ok, meta = _sync(
        [("LOG_LEVEL", "debug", "config"), ("DB_PASSWORD", "hunter2", "secret")],
        kms_key_id="alias/my-key",
        config_as_string=True,
    )

    assert ok, meta
    assert ssm.parameters[f"{PATH}/LOG_LEVEL"]["Type"] == "String"
    password = ssm.parameters[f"{PATH}/DB_PASSWORD"]
    assert (password["Type"], password["KeyId"], password["Value"]) == (
        "SecureString",
        "alias/my-key",
        "hunter2",
    )
    assert password["Tags"] == ssm.tags_for(SYNC, created=True)
    assert "2 created, 0 updated, 0 unchanged, 0 deleted" in meta["message"]


def test_config_secrets_stay_secure_unless_asked(ssm):
    _sync([("LOG_LEVEL", "debug", "config")])

    assert ssm.parameters[f"{PATH}/LOG_LEVEL"]["Type"] == "SecureString"


def test_a_resync_writes_only_what_changed_and_deletes_what_left_phase(ssm):
    _sync([("A", "1", "secret"), ("B", "2", "secret"), ("GONE", "3", "secret")])
    ssm.add(f"{PATH}/NOT_PHASE", "keep")
    ssm.add("/my-service/dev/nested/DEEP", "keep")
    ssm.writes.clear()

    ok, meta = _sync([("A", "1", "secret"), ("B", "changed", "secret")])

    assert ok, meta
    assert ssm.writes == [f"{PATH}/B"]
    assert f"{PATH}/GONE" not in ssm.parameters
    assert f"{PATH}/NOT_PHASE" in ssm.parameters
    assert "/my-service/dev/nested/DEEP" in ssm.parameters
    assert "0 created, 1 updated, 1 unchanged, 1 deleted" in meta["message"]


def test_a_type_or_key_change_is_written(ssm):
    _sync([("A", "1", "config"), ("B", "2", "secret")])
    ssm.writes.clear()

    _sync([("A", "1", "config"), ("B", "2", "secret")], "alias/my-key", True)

    assert ssm.writes == [f"{PATH}/A", f"{PATH}/B"]
    assert ssm.parameters[f"{PATH}/A"]["Type"] == "String"
    assert ssm.parameters[f"{PATH}/B"]["KeyId"] == "alias/my-key"


def test_without_a_key_of_its_own_the_sync_leaves_each_parameters_key(ssm):
    ssm.add(f"{PATH}/SAME", "1", key="alias/customer-key")
    ssm.add(f"{PATH}/CHANGED", "old", key="alias/customer-key")

    ok, meta = _sync([("SAME", "1", "secret"), ("CHANGED", "new", "secret")])

    assert ok, meta
    assert ssm.writes == [f"{PATH}/CHANGED"]
    assert ssm.parameters[f"{PATH}/CHANGED"]["KeyId"] == "alias/customer-key"
    assert ssm.parameters[f"{PATH}/SAME"]["KeyId"] == "alias/customer-key"


def test_a_parameter_on_a_broken_key_fails_on_its_own(ssm):
    ssm.add(f"{PATH}/BROKEN", "old", key="alias/disabled-key")
    ssm.broken_keys.add("alias/disabled-key")

    ok, meta = _sync([("A", "1", "secret"), ("BROKEN", "new", "secret")])

    assert not ok
    assert f"{PATH}/BROKEN: InvalidKeyId" in meta["message"]
    assert ssm.parameters[f"{PATH}/A"]["Value"] == "1"


@pytest.mark.parametrize(
    "tags",
    [
        {"managed_by": "phase", "phase_sync": "sync-2", "phase_org": ORG},
        {"managed_by": "phase", "phase_org": "org-2"},
    ],
    ids=["another live sync", "another organisation"],
)
def test_a_parameter_phase_manages_elsewhere_is_left_alone(ssm, tags):
    name = f"{PATH}/A"
    ssm.add(name, "theirs", tags=tags)

    ok, meta = _sync([("A", "ours", "secret")], owner_is_active=lambda sync: True)

    assert not ok
    assert "managed by a different Phase sync" in meta["message"]
    assert ssm.parameters[name]["Value"] == "theirs"


@pytest.mark.parametrize(
    ("tags", "kept"),
    [
        ({"team": "payments"}, True),
        (
            {
                "managed_by": "phase",
                "phase_sync": "sync-2",
                "phase_org": ORG,
                "phase_created": "sync-2",
            },
            False,
        ),
    ],
    ids=["created outside Phase", "created by a deleted sync"],
)
def test_a_parameter_with_the_same_name_is_taken_over(ssm, tags, kept):
    name = f"{PATH}/A"
    ssm.add(name, "old", tags=tags)

    ok, meta = _sync([("A", "new", "secret")], owner_is_active=lambda sync: False)

    assert ok, meta
    assert ssm.parameters[name]["Value"] == "new"
    assert ssm.parameters[name]["Tags"]["phase_sync"] == SYNC

    ok, meta = _sync([])

    assert ok, meta
    if kept:
        assert ssm.parameters[name]["Tags"] == {"team": "payments"}
        assert "1 released" in meta["message"]
    else:
        assert name not in ssm.parameters


def test_an_empty_value_leaves_the_parameter_as_it_was(ssm):
    _sync([("A", "1", "secret")])

    ok, meta = _sync([("A", "", "secret")])

    assert ok, meta
    assert ssm.parameters[f"{PATH}/A"]["Value"] == "1"
    assert "empty values" in meta["message"]


@pytest.mark.parametrize(
    ("key", "value", "message"),
    [
        ("BAD KEY", "x", "Rename: BAD KEY"),
        ("BIG", "x" * 8193, "Too large: BIG"),
    ],
)
def test_nothing_is_written_when_a_key_cant_be_synced(ssm, key, value, message):
    _sync([("A", "1", "secret")])
    ssm.writes.clear()

    ok, meta = _sync([(key, value, "secret")])

    assert not ok
    assert "Nothing was synced" in meta["message"] and message in meta["message"]
    assert ssm.writes == [] and f"{PATH}/A" in ssm.parameters


def test_a_denied_write_stops_the_sync(ssm):
    ssm.denied.add(f"{PATH}/B")

    ok, meta = _sync([("A", "1", "secret"), ("B", "2", "secret"), ("C", "3", "secret")])

    assert not ok
    assert "AccessDeniedException" in meta["message"]
    assert "Stopped part-way" in meta["message"]
    assert f"{PATH}/C" not in ssm.parameters


def test_a_refused_role_is_reported_in_phases_words():
    error = ClientError(
        {
            "Error": {
                "Code": "AccessDenied",
                "Message": "User: arn:aws:sts::1:assumed-role/phase/task is not authorized",
            }
        },
        "AssumeRole",
    )
    with patch.object(parameter_store, "ssm_client", side_effect=error):
        ok, meta = _sync([("A", "1", "secret")])

    assert not ok
    assert "assumed-role" not in meta["message"]
    assert "didn't let Phase assume the role" in meta["message"]


@pytest.mark.parametrize(
    ("path", "expected"),
    [
        ("/my-service/dev/", "/my-service/dev"),
        ("my-service", "/my-service"),
        ("/my/aws/x", "/my/aws/x"),
        ("/AWS/x", ValueError),
        ("/aws-tools", ValueError),
        ("/SSMx", ValueError),
        ("/a b", ValueError),
        ("/", ValueError),
        ("/" + "/".join(["l"] * 15), ValueError),
    ],
)
def test_parameter_paths(path, expected):
    if expected is ValueError:
        with pytest.raises(ValueError):
            validate_parameter_path(path)
    else:
        assert validate_parameter_path(path) == expected


@pytest.mark.parametrize(
    ("key", "valid"),
    [
        ("alias/my-key", True),
        ("1234abcd-12ab-34cd-56ef-1234567890ab", True),
        ("mrk-1234abcd12ab34cd56ef1234567890ab", True),
        ("arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab", True),
        ("arn:aws:kms:eu-west-1:123456789012:alias/my-key", False),
        ("my-key", False),
    ],
)
def test_kms_keys(key, valid):
    if valid:
        assert validate_kms_key_id(key, "us-east-1") == key
    else:
        with pytest.raises(ValueError):
            validate_kms_key_id(key, "us-east-1")


def test_the_job_reads_secret_types_and_refuses_a_role_saved_with_access_keys():
    from api.tasks import syncing as tasks

    env_sync = MagicMock()
    env_sync.authentication.provider = "aws"
    env_sync.authentication.credentials = {"role_arn": "sealed"}
    with patch.object(tasks, "handle_sync_event") as handle, patch.object(
        tasks, "sync_aws_parameter_store"
    ) as sync:
        tasks.perform_aws_parameter_store_sync(env_sync)
        _, run = handle.call_args.args
        ok, meta = run([])

    assert handle.call_args.kwargs == {"include_type": True}
    assert not ok and meta["message"] == tasks.ROLE_ARN_OUTSIDE_ASSUME_ROLE_MESSAGE
    sync.assert_not_called()


@pytest.mark.parametrize(
    ("other", "same"),
    [
        ({"region": "eu-west-1", "parameter_path": "/web/prod"}, True),
        ({"region": "eu-west-1", "parameter_path": "web/prod/"}, True),
        ({"region": "eu-west-1", "parameter_path": "/web/staging"}, False),
        ({"region": "eu-west-1", "parameter_path": "/web"}, False),
        ({"region": "us-east-1", "parameter_path": "/web/prod"}, False),
    ],
)
def test_syncs_write_the_same_parameters_only_at_one_path_and_region(other, same):
    from api.utils.syncing.aws.parameter_store import same_destination

    options = {"region": "eu-west-1", "parameter_path": "/web/prod"}

    assert same_destination(options, other) is same
