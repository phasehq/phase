"""IAM users Phase creates, SES SMTP credentials, ElastiCache passwords, and
the engine pieces they rely on."""

import base64
import hashlib
import hmac
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from botocore.exceptions import ClientError

from ee.integrations.secrets.providers import aws, aws_elasticache
from ee.integrations.secrets.providers.aws import AWSProvider, AWSSESSMTPProvider
from ee.integrations.secrets.providers.aws_elasticache import AWSElastiCacheProvider
from ee.integrations.secrets.providers.exceptions import (
    ProviderConfigError,
    ProviderTransientError,
)
from ee.integrations.secrets.rotation import engine
from ee.integrations.secrets.rotation.utils import validate_provider_config

ROOT = {"access_key_id": "AKIAROOT", "secret_access_key": "root", "region": "us-east-1"}
CREATE = {
    "user_mode": "create",
    "new_user_name": "phase-mailer",
    "user_path": "/phase/",
    "policy_arns": ["arn:aws:iam::aws:policy/ReadOnlyAccess"],
    "inline_policy": {"Version": "2012-10-17", "Statement": []},
    "group_names": ["deployers"],
}


def _error(code, operation="Op"):
    return ClientError({"Error": {"Code": code, "Message": code}}, operation)


@pytest.fixture
def iam():
    iam = MagicMock(name="iam")
    iam.create_access_key.return_value = {
        "AccessKey": {"UserName": "phase-mailer", "AccessKeyId": "AKIANEW", "SecretAccessKey": "s3cret"}
    }
    with patch.object(aws, "_client", return_value=iam), patch.object(
        aws, "wait_until_usable", return_value=True
    ):
        yield iam


def test_a_new_user_is_created_with_its_permissions_and_tagged(iam):
    iam.get_user.side_effect = _error("NoSuchEntity")

    result = AWSProvider.mint(ROOT, CREATE, caller_id="rs-1")

    iam.create_user.assert_called_once_with(
        UserName="phase-mailer",
        Path="/phase/",
        Tags=[{"Key": "phase-rotating-secret", "Value": "rs-1"}],
    )
    iam.attach_user_policy.assert_called_once_with(
        UserName="phase-mailer", PolicyArn="arn:aws:iam::aws:policy/ReadOnlyAccess"
    )
    iam.put_user_policy.assert_called_once()
    iam.add_user_to_group.assert_called_once_with(GroupName="deployers", UserName="phase-mailer")
    assert result.provider_credential_id == "phase-mailer:AKIANEW"
    assert result.metadata["user_created"] is True


def test_a_user_phase_created_earlier_is_reused(iam):
    iam.list_user_tags.return_value = {"Tags": [{"Key": "phase-rotating-secret", "Value": "rs-1"}]}

    AWSProvider.mint(ROOT, CREATE, caller_id="rs-1")

    iam.create_user.assert_not_called()
    iam.create_access_key.assert_called_once_with(UserName="phase-mailer")


def test_someone_elses_user_is_never_taken_over(iam):
    iam.list_user_tags.return_value = {"Tags": []}

    with pytest.raises(ProviderConfigError) as exc:
        AWSProvider.mint(ROOT, CREATE, caller_id="rs-1")

    assert "already exists" in exc.value.user_message

    iam.create_access_key.assert_not_called()


def test_a_half_created_user_is_removed_again(iam):
    iam.get_user.side_effect = _error("NoSuchEntity")
    iam.add_user_to_group.side_effect = _error("NoSuchEntity", "AddUserToGroup")
    iam.list_access_keys.return_value = {"AccessKeyMetadata": []}

    with pytest.raises(ProviderConfigError):
        AWSProvider.mint(ROOT, CREATE, caller_id="rs-1")

    iam.delete_user.assert_called_once_with(UserName="phase-mailer")
    iam.create_access_key.assert_not_called()


@pytest.mark.parametrize(
    ("config", "tags", "deleted"),
    [
        (CREATE, [{"Key": "phase-rotating-secret", "Value": "rs-1"}], True),
        (CREATE, [{"Key": "phase-rotating-secret", "Value": "rs-2"}], False),
        ({"user_mode": "existing", "user_name": "phase-mailer"}, [], None),
    ],
    ids=["ours", "another rotating secret's", "an existing user"],
)
def test_teardown_deletes_only_the_user_phase_created(iam, config, tags, deleted):
    iam.list_user_tags.return_value = {"Tags": tags}
    iam.list_access_keys.return_value = {"AccessKeyMetadata": [{"AccessKeyId": "AKIAOLD"}]}

    result = AWSProvider.teardown(ROOT, config, caller_id="rs-1")

    assert (result or {}).get("deleted") is deleted
    assert iam.delete_user.called is bool(deleted)


def _documented_smtp_password(secret, region):
    # AWS's algorithm, written out independently of the provider.
    key = ("AWS4" + secret).encode()
    for message in ("11111111", region, "ses", "aws4_request", "SendRawEmail"):
        key = hmac.new(key, message.encode(), hashlib.sha256).digest()
    return base64.b64encode(b"\x04" + key).decode()


def test_ses_smtp_outputs(iam):
    config = {"ses_region": "eu-central-1", "user_mode": "existing", "user_name": "phase-mailer"}

    result = AWSSESSMTPProvider.mint(ROOT, config, caller_id="rs-1")

    assert result.values == {
        "smtp_username": "AKIANEW",
        "smtp_password": _documented_smtp_password("s3cret", "eu-central-1"),
        "smtp_host": "email-smtp.eu-central-1.amazonaws.com",
    }
    assert "s3cret" not in str(result.metadata)


def test_ses_create_mode_defaults_to_a_send_only_policy():
    field = next(f for f in AWSSESSMTPProvider.config_schema if f.id == "inline_policy")
    assert field.default["Statement"][0]["Action"] == "ses:SendRawEmail"


@pytest.mark.parametrize(
    ("config", "message"),
    [
        ({"user_mode": "existing"}, "'Existing IAM user' is required."),
        ({"user_mode": "create"}, "'New user name' is required."),
    ],
)
def test_only_the_chosen_modes_fields_are_required(config, message):
    with pytest.raises(ProviderConfigError) as exc:
        validate_provider_config("aws", config)
    assert exc.value.user_message == message


# ---- ElastiCache --------------------------------------------------------------

EC_EXISTING = {"region": "eu-central-1", "user_mode": "existing", "user_id": "app-user"}
EC_CREATE = {
    "region": "eu-central-1",
    "user_mode": "create",
    "new_user_id": "phase-app",
    "new_user_name": "phase-app",
    "engine": "valkey",
    "access_string": "on ~* +@all",
    "user_group_id": "app-group",
}
USER = {
    "UserId": "app-user",
    "UserName": "app-user",
    "Status": "active",
    "ARN": "arn:aws:elasticache:eu-central-1:123456789012:user:app-user",
    "Authentication": {"Type": "password", "PasswordCount": 1},
    "UserGroupIds": ["app-group"],
}


@pytest.fixture
def ec():
    ec = MagicMock(name="elasticache")
    ec.describe_users.return_value = {"Users": [USER]}
    with patch.object(aws_elasticache, "client", return_value=ec):
        yield ec


def _passwords_set(ec):
    return ec.modify_user.call_args.kwargs["AuthenticationMode"]["Passwords"]


def test_a_rotation_keeps_the_newest_password_next_to_the_new_one(ec):
    live = [{"username": "app-user", "password": "newest"}, {"password": "older"}]

    result = AWSElastiCacheProvider.mint(ROOT, EC_EXISTING, caller_id="rs-1", live_values=live)

    assert _passwords_set(ec) == ["newest", result.values["password"]]
    assert len(result.values["password"]) == 40
    assert result.values["username"] == "app-user"
    assert result.provider_credential_id.startswith("eu-central-1:app-user:")


def test_the_first_rotation_replaces_the_users_password(ec):
    result = AWSElastiCacheProvider.mint(ROOT, EC_EXISTING, caller_id="rs-1", live_values=[])

    assert _passwords_set(ec) == [result.values["password"]]


@pytest.mark.parametrize(
    ("live", "kept"),
    [([{"password": "current"}], ["current"]), ([], None)],
    ids=["keeps the live password", "none left"],
)
def test_revoking_leaves_only_the_passwords_still_in_use(ec, live, kept):
    AWSElastiCacheProvider.revoke(ROOT, "eu-central-1:app-user:abcd1234", live_values=live)

    passwords = _passwords_set(ec)
    if kept:
        assert passwords == kept
    else:
        # A password nobody knows, so the revoked one stops working.
        assert len(passwords) == 1 and len(passwords[0]) == 40


def test_a_user_that_signs_in_with_iam_is_refused(ec):
    ec.describe_users.return_value = {
        "Users": [{**USER, "Authentication": {"Type": "iam"}}]
    }

    with pytest.raises(ProviderConfigError) as exc:
        AWSElastiCacheProvider.mint(ROOT, EC_EXISTING, caller_id="rs-1", live_values=[])

    assert "signs in with IAM" in exc.value.user_message


def test_a_new_user_is_created_and_added_to_its_group(ec):
    ec.describe_users.side_effect = [_error("UserNotFound"), {"Users": [{**USER, "UserId": "phase-app"}]}]
    ec.create_user.return_value = {**USER, "UserId": "phase-app", "UserName": "phase-app", "UserGroupIds": []}

    AWSElastiCacheProvider.mint(ROOT, EC_CREATE, caller_id="rs-1", live_values=[])

    create = ec.create_user.call_args.kwargs
    assert create["Tags"] == [{"Key": "phase-rotating-secret", "Value": "rs-1"}]
    assert create["AccessString"] == "on ~* +@all"
    ec.modify_user_group.assert_called_once_with(UserGroupId="app-group", UserIdsToAdd=["phase-app"])


def test_a_busy_user_is_retried():
    ec = MagicMock()
    ec.describe_users.return_value = {"Users": [USER]}
    ec.modify_user.side_effect = _error("InvalidUserState", "ModifyUser")
    with patch.object(aws_elasticache, "client", return_value=ec):
        with pytest.raises(ProviderTransientError):
            AWSElastiCacheProvider.mint(ROOT, EC_EXISTING, caller_id="rs-1", live_values=[])


# ---- Engine ------------------------------------------------------------------


def _credential(status, created):
    cred = SimpleNamespace(id=f"{status}-{created}", status=status, created_at=created, revoke_job_id="job")
    cred.refresh_from_db = lambda: None
    return cred


@pytest.mark.parametrize("revoke_works", [True, False])
def test_the_oldest_expiring_credential_makes_room_first(revoke_works):
    active, expiring = _credential("active", 2), _credential("expiring", 1)
    rotating_secret = MagicMock(provider="aws")
    rotating_secret.credentials.filter.return_value.order_by.return_value = [expiring, active]

    def revoke(credential_id, **kwargs):
        assert kwargs["reason"] == "credential_limit"
        if revoke_works:
            expiring.status = "revoked"

    with patch.object(engine, "revoke_credential", side_effect=revoke) as revoke_credential, patch.object(
        engine, "_cancel_job"
    ):
        if revoke_works:
            engine._free_credential_slot(rotating_secret, actor_kwargs={})
        else:
            with pytest.raises(ProviderTransientError):
                engine._free_credential_slot(rotating_secret, actor_kwargs={})

    revoke_credential.assert_called_once()
    assert revoke_credential.call_args.args == (expiring.id,)


def test_providers_without_a_limit_mint_straight_away():
    rotating_secret = MagicMock(provider="openai")
    with patch.object(engine, "revoke_credential") as revoke_credential:
        engine._free_credential_slot(rotating_secret, actor_kwargs={})
    revoke_credential.assert_not_called()


def test_teardown_is_retried_while_aws_is_busy():
    rotating_secret = MagicMock(provider="aws_elasticache", authentication_id="cred-1", config=EC_CREATE, id="rs-1")
    model = MagicMock()
    model.objects.get.return_value = rotating_secret
    scheduler = MagicMock()
    with patch.object(engine.apps, "get_model", return_value=model), patch.object(
        engine, "get_credentials", return_value=ROOT
    ), patch.object(
        AWSElastiCacheProvider,
        "teardown",
        side_effect=ProviderTransientError("busy", user_message="busy"),
    ), patch.object(engine, "record_event") as record_event, patch.object(
        engine, "_scheduler", return_value=scheduler
    ):
        engine.teardown_rotating_secret("rs-1")

    assert record_event.call_args.args[1] == "revoke_failed"
    assert record_event.call_args.kwargs["metadata"]["teardown"] is True
    assert scheduler.enqueue_at.call_args.args[2:] == ("rs-1", 2)
