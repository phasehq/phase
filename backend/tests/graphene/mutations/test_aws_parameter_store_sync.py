from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from graphql import GraphQLError

from backend.graphene.mutations import syncing as mutations

pytestmark = pytest.mark.usefixtures("no_reference_checks")

KEY_ARN = "arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab"


def _make_info():
    info = MagicMock()
    info.context.user.userId = "actor-1"
    return info


def _patch_create(
    monkeypatch,
    *,
    provider="aws_assume_role",
    credentials=None,
    credential_org=None,
    existing=(),
    env_access=True,
    permission=True,
):
    org = MagicMock(id="org-1")
    env = MagicMock(id="env-1")
    env.app.id = "app-1"
    env.app.organisation = org
    env.app.sse_enabled = True
    env_model = MagicMock()
    env_model.objects.get.return_value = env
    monkeypatch.setattr(mutations, "Environment", env_model)

    credential = MagicMock(
        id="cred-1",
        organisation=credential_org or org,
        provider=provider,
        credentials=credentials or {"role_arn": "sealed", "region": "sealed"},
    )
    creds_model = MagicMock()
    # As every sync does: an Agent Connection's credential is not found.
    creds_model.integrations.get.return_value = credential
    monkeypatch.setattr(mutations, "ProviderCredentials", creds_model)

    sync_model = MagicMock()
    sync_model.objects.filter.return_value = [SimpleNamespace(options=o) for o in existing]
    monkeypatch.setattr(mutations, "EnvironmentSync", sync_model)

    monkeypatch.setattr(mutations, "user_can_access_app", MagicMock(return_value=True))
    monkeypatch.setattr(
        mutations, "user_can_access_environment", MagicMock(return_value=env_access)
    )
    monkeypatch.setattr(mutations, "user_has_permission", MagicMock(return_value=permission))
    trigger = MagicMock()
    monkeypatch.setattr(mutations, "trigger_sync_tasks", trigger)
    return SimpleNamespace(env_model=env_model, sync_model=sync_model, trigger=trigger)


def _create(**overrides):
    kwargs = {
        "env_id": "env-1",
        "path": "/",
        "credential_id": "cred-1",
        "region": "us-east-1",
        "parameter_path": "/my-service/production/",
    }
    kwargs.update(overrides)
    return mutations.CreateAWSParameterStoreSync.mutate(None, _make_info(), **kwargs)


def test_create_a_sync(monkeypatch):
    mocks = _patch_create(monkeypatch)

    _create(kms_key_id=KEY_ARN, config_as_string=True)

    create_kwargs = mocks.sync_model.objects.create.call_args.kwargs
    assert create_kwargs["service"] == "aws_parameter_store"
    assert create_kwargs["options"] == {
        "region": "us-east-1",
        "parameter_path": "/my-service/production",
        "config_as_string": True,
        "kms_key_id": KEY_ARN,
    }
    mocks.trigger.assert_called_once()


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"region": "us-east-1.evil.example"}, "Choose an AWS region"),
        ({"parameter_path": "/aws-tools/prod"}, "reserves parameter paths"),
        ({"parameter_path": "/a b"}, "can only contain"),
        ({"kms_key_id": KEY_ARN.replace("us-east-1", "eu-west-1")}, "same region"),
    ],
)
def test_invalid_input_is_rejected_before_any_lookup(monkeypatch, overrides, message):
    mocks = _patch_create(monkeypatch)

    with pytest.raises(GraphQLError, match=message):
        _create(**overrides)

    mocks.env_model.objects.get.assert_not_called()


@pytest.mark.parametrize(
    ("provider", "credentials", "credential_org", "message"),
    [
        ("gcp", None, None, "can't be used with AWS Parameter Store"),
        # Access keys that also name a role: never assumed.
        ("aws", {"role_arn": "sealed", "access_key_id": "sealed"}, None, "can't be used"),
        ("aws_assume_role", None, MagicMock(id="org-2"), "does not belong"),
    ],
)
def test_unusable_credentials_are_rejected(
    monkeypatch, provider, credentials, credential_org, message
):
    mocks = _patch_create(
        monkeypatch, provider=provider, credentials=credentials, credential_org=credential_org
    )

    with pytest.raises(GraphQLError, match=message):
        _create()

    mocks.sync_model.objects.create.assert_not_called()


def test_access_keys_without_a_role_can_be_used(monkeypatch):
    mocks = _patch_create(
        monkeypatch, provider="aws", credentials={"access_key_id": "sealed"}
    )

    _create()

    mocks.sync_model.objects.create.assert_called_once()


def test_a_second_sync_to_the_same_path_is_rejected(monkeypatch):
    existing = [{"region": "us-east-1", "parameter_path": "/my-service/production"}]
    mocks = _patch_create(monkeypatch, existing=existing)

    with pytest.raises(GraphQLError, match="already writes to this parameter path"):
        _create()

    mocks.sync_model.objects.create.assert_not_called()


@pytest.mark.parametrize(
    ("env_access", "permission", "message"),
    [
        (False, True, "access to this environment"),
        (True, False, "permission to create Integrations"),
    ],
)
def test_create_requires_access_and_permission(monkeypatch, env_access, permission, message):
    mocks = _patch_create(monkeypatch, env_access=env_access, permission=permission)

    with pytest.raises(GraphQLError, match=message):
        _create()

    mocks.sync_model.objects.create.assert_not_called()
