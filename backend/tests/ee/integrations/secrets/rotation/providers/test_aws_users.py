"""IAM users Phase creates, SES SMTP credentials, ElastiCache passwords, and
the engine pieces they rely on."""

import base64
import hashlib
import hmac
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from botocore.exceptions import ClientError

from api.models import RotatingSecret, RotatingSecretCredential
from ee.integrations.secrets.providers import aws, aws_elasticache
from ee.integrations.secrets.providers.aws import AWSProvider, AWSSESSMTPProvider
from ee.integrations.secrets.providers.aws_elasticache import AWSElastiCacheProvider
from ee.integrations.secrets.providers.base import ExistingCredential
from ee.integrations.secrets.providers.exceptions import (
    ProviderConfigError,
    ProviderNotFound,
    ProviderTransientError,
)
from ee.integrations.secrets.rotation import engine, utils
from ee.integrations.secrets.rotation.utils import validate_provider_config

ROOT = {"access_key_id": "AKIAROOT", "secret_access_key": "root", "region": "us-east-1"}
ACCOUNT = "123456789012"
OTHER_ACCOUNT = "210987654321"
EXISTING = {"user_mode": "existing", "user_name": "phase-mailer"}
CREATE = {
    "user_mode": "create",
    "new_user_name": "phase-mailer",
    "user_path": "/phase/",
    "policy_arns": ["arn:aws:iam::aws:policy/ReadOnlyAccess"],
    "inline_policy": {"Version": "2012-10-17", "Statement": []},
    "group_names": ["deployers"],
}
OURS = [{"Key": "phase-rotating-secret", "Value": "rs-1"}]
THEIRS = [{"Key": "phase-rotating-secret", "Value": "rs-2"}]


def _error(code, operation="Op"):
    return ClientError({"Error": {"Code": code, "Message": code}}, operation)


@pytest.fixture
def iam():
    iam = MagicMock(name="iam")
    iam.list_user_tags.return_value = {"Tags": []}
    iam.create_access_key.return_value = {
        "AccessKey": {"UserName": "phase-mailer", "AccessKeyId": "AKIANEW", "SecretAccessKey": "s3cret"}
    }
    with patch.object(aws, "_client", return_value=iam), patch.object(
        aws, "account_of", return_value=ACCOUNT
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
    assert result.provider_credential_id == f"{ACCOUNT}:phase-mailer:AKIANEW"
    assert result.metadata["user_created"] is True


def test_a_user_phase_created_earlier_is_reused(iam):
    iam.list_user_tags.return_value = {"Tags": OURS}

    AWSProvider.mint(ROOT, CREATE, caller_id="rs-1")

    iam.create_user.assert_not_called()
    iam.create_access_key.assert_called_once_with(UserName="phase-mailer")


@pytest.mark.parametrize(
    ("config", "tags"),
    [(CREATE, []), (CREATE, THEIRS), (EXISTING, THEIRS)],
    ids=["new, but the name is taken", "new, but another secret's", "existing, another secret's"],
)
def test_someone_elses_user_is_never_taken_over(iam, config, tags):
    iam.list_user_tags.return_value = {"Tags": tags}

    with pytest.raises(ProviderConfigError):
        AWSProvider.mint(ROOT, config, caller_id="rs-1")

    iam.create_access_key.assert_not_called()


@pytest.mark.parametrize("failing", ["add_user_to_group", "create_access_key"])
def test_a_half_created_user_is_removed_again(iam, failing):
    iam.get_user.side_effect = _error("NoSuchEntity")
    getattr(iam, failing).side_effect = _error("AccessDenied")
    iam.list_access_keys.return_value = {"AccessKeyMetadata": []}

    with pytest.raises(Exception):
        AWSProvider.mint(ROOT, CREATE, caller_id="rs-1")

    iam.delete_user.assert_called_once_with(UserName="phase-mailer")


@pytest.mark.parametrize(
    ("config", "tags", "deleted"),
    [(CREATE, OURS, True), (CREATE, THEIRS, False), (EXISTING, [], None)],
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
    result = AWSSESSMTPProvider.mint(
        ROOT, {**EXISTING, "ses_region": "eu-central-1"}, caller_id="rs-1"
    )

    assert result.values == {
        "smtp_username": "AKIANEW",
        "smtp_password": _documented_smtp_password("s3cret", "eu-central-1"),
        "smtp_host": "email-smtp.eu-central-1.amazonaws.com",
    }
    assert "s3cret" not in str(result.metadata)


@pytest.mark.parametrize("region", ["cn-north-1", "il-central-1", "eu-west-9"])
def test_ses_regions_without_smtp_are_refused(region):
    with pytest.raises(ProviderConfigError):
        AWSSESSMTPProvider.validate_config({**EXISTING, "ses_region": region})


def test_ses_create_mode_defaults_to_a_send_only_policy():
    field = next(f for f in AWSSESSMTPProvider.config_schema if f.id == "inline_policy")
    assert field.default["Statement"][0]["Action"] == "ses:SendRawEmail"


@pytest.mark.parametrize(
    ("config", "message"),
    [
        ({"user_mode": "existing"}, "'IAM user' is required."),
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
    "access_string": "on ~* +@all",
    "user_group_id": "app-group",
}
USER = {
    "UserId": "app-user",
    "UserName": "app-user",
    "Status": "active",
    "ARN": f"arn:aws:elasticache:eu-central-1:{ACCOUNT}:user:app-user",
    "Authentication": {"Type": "password", "PasswordCount": 1},
    "UserGroupIds": ["app-group"],
}


@pytest.fixture
def ec():
    ec = MagicMock(name="elasticache")
    ec.describe_users.return_value = {"Users": [USER]}
    ec.describe_user_groups.return_value = {"UserGroups": [{"Status": "active", "Engine": "redis"}]}
    ec.list_tags_for_resource.return_value = {"TagList": []}
    with patch.object(aws_elasticache, "client", return_value=ec), patch.object(
        aws_elasticache, "account_of", return_value=ACCOUNT
    ), patch.object(aws_elasticache.time, "sleep"):
        yield ec


def _passwords_set(ec):
    return ec.modify_user.call_args.kwargs["AuthenticationMode"]["Passwords"]


def test_a_rotation_keeps_the_newest_password_next_to_the_new_one(ec):
    live = [{"username": "app-user", "password": "newest"}, {"password": "older"}]

    result = AWSElastiCacheProvider.mint(ROOT, EC_EXISTING, caller_id="rs-1", live_values=live)

    assert _passwords_set(ec) == ["newest", result.values["password"]]
    assert len(result.values["password"]) == 40
    assert result.values["username"] == "app-user"
    assert result.provider_credential_id.startswith(f"{ACCOUNT}:eu-central-1:app-user:")


def test_a_password_change_waits_for_the_last_one_to_apply(ec):
    busy = {**USER, "Status": "modifying"}
    ec.describe_users.side_effect = [{"Users": [busy]}, {"Users": [USER]}]
    seen_before_change = []
    ec.modify_user.side_effect = lambda **_: seen_before_change.append(ec.describe_users.call_count)

    AWSElastiCacheProvider.mint(ROOT, EC_EXISTING, caller_id="rs-1", live_values=[])

    assert seen_before_change == [2]


def test_a_user_still_busy_after_the_wait_is_retried_later(ec):
    ec.describe_users.return_value = {"Users": [{**USER, "Status": "modifying"}]}

    with patch.object(AWSElastiCacheProvider, "busy_timeout_seconds", 0):
        with pytest.raises(ProviderTransientError):
            AWSElastiCacheProvider.mint(ROOT, EC_EXISTING, caller_id="rs-1", live_values=[])

    ec.modify_user.assert_not_called()


@pytest.mark.parametrize(
    ("live", "kept"),
    [([{"password": "current"}], ["current"]), ([], None)],
    ids=["keeps the live password", "none left"],
)
def test_revoking_leaves_only_the_passwords_still_in_use(ec, live, kept):
    AWSElastiCacheProvider.revoke(
        ROOT, f"{ACCOUNT}:eu-central-1:app-user:abcd1234", live_values=live
    )

    passwords = _passwords_set(ec)
    if kept:
        assert passwords == kept
    else:
        # A password nobody knows, so the revoked one stops working.
        assert len(passwords) == 1 and len(passwords[0]) == 40


def test_a_user_switched_to_iam_keeps_signing_in_with_it(ec):
    ec.describe_users.return_value = {"Users": [{**USER, "Authentication": {"Type": "iam"}}]}

    with pytest.raises(ProviderNotFound):
        AWSElastiCacheProvider.revoke(
            ROOT, f"{ACCOUNT}:eu-central-1:app-user:abcd", live_values=[]
        )

    ec.modify_user.assert_not_called()


def test_a_revoke_in_another_account_changes_nothing(ec):
    with pytest.raises(ProviderConfigError):
        AWSElastiCacheProvider.revoke(
            ROOT, "210987654321:eu-central-1:app-user:abcd1234", live_values=[]
        )

    ec.modify_user.assert_not_called()


@pytest.mark.parametrize(
    ("user", "tags", "message"),
    [
        ({**USER, "Authentication": {"Type": "iam"}}, [], "signs in with IAM"),
        (USER, THEIRS, "belongs to another Phase rotating secret"),
    ],
)
def test_users_phase_cant_rotate_are_refused(ec, user, tags, message):
    ec.describe_users.return_value = {"Users": [user]}
    ec.list_tags_for_resource.return_value = {"TagList": tags}

    with pytest.raises(ProviderConfigError) as exc:
        AWSElastiCacheProvider.mint(ROOT, EC_EXISTING, caller_id="rs-1", live_values=[])

    assert message in exc.value.user_message
    ec.modify_user.assert_not_called()


def test_awss_own_user_group_is_not_offered(ec):
    ec.get_paginator.return_value.paginate.return_value = [
        {"UserGroups": [{"UserGroupId": "default.iam-user-group"}, {"UserGroupId": "app-group"}]}
    ]

    options = AWSElastiCacheProvider.list_resources(ROOT, "elasticache_user_group", EC_CREATE)

    assert [option.id for option in options] == ["app-group"]
    with pytest.raises(ProviderConfigError) as exc:
        validate_provider_config(
            "aws_elasticache", {**EC_CREATE, "user_group_id": "default.iam-user-group"}
        )
    assert "AWS manages the user group" in exc.value.user_message


def test_a_new_user_gets_its_groups_engine_and_joins_it(ec):
    created = {**USER, "UserId": "phase-app", "UserName": "phase-app", "UserGroupIds": []}
    ec.describe_users.side_effect = [_error("UserNotFound"), {"Users": [created]}]

    AWSElastiCacheProvider.mint(
        ROOT, {**EC_CREATE, "new_user_id": "Phase-App"}, caller_id="rs-1", live_values=[]
    )

    create = ec.create_user.call_args.kwargs
    # AWS stores IDs in lower case.
    assert create["UserId"] == "phase-app"
    assert create["Tags"] == [{"Key": "phase-rotating-secret", "Value": "rs-1"}]
    assert create["Engine"] == "redis"
    ec.modify_user_group.assert_called_once_with(UserGroupId="app-group", UserIdsToAdd=["phase-app"])


def test_a_username_the_group_already_has_is_refused_before_a_user_is_created(ec):
    ec.describe_users.side_effect = _error("UserNotFound")
    ec.describe_user_groups.return_value = {"UserGroups": [{"UserIds": ["other-id"]}]}
    ec.get_paginator.return_value.paginate.return_value = [
        {"Users": [{"UserId": "other-id", "UserName": "phase-app"}]}
    ]

    with pytest.raises(ProviderConfigError) as exc:
        AWSElastiCacheProvider.mint(ROOT, EC_CREATE, caller_id="rs-1", live_values=[])

    assert "already has a user named 'phase-app'" in exc.value.user_message
    ec.create_user.assert_not_called()


def test_a_deleted_group_is_noticed_before_a_password_is_dropped(ec):
    ec.list_tags_for_resource.return_value = {
        "TagList": [{"Key": "phase-rotating-secret", "Value": "rs-1"}]
    }
    ec.describe_user_groups.side_effect = _error("UserGroupNotFound")

    with pytest.raises(ProviderConfigError) as exc:
        AWSElastiCacheProvider.mint(ROOT, EC_CREATE, caller_id="rs-1", live_values=[])

    assert "user group 'app-group' wasn't found" in exc.value.user_message
    ec.modify_user.assert_not_called()


# ---- Engine and mutations -------------------------------------------------------


def _credential(status, created):
    cred = SimpleNamespace(
        id=f"{status}-{created}",
        status=status,
        created_at=created,
        revoke_job_id="job",
        revoked_at=None,
        last_failure_reason="AWS denied the request",
    )
    cred.refresh_from_db = lambda: None
    return cred


@pytest.mark.parametrize(
    ("outcome", "error"),
    [("revoked", None), ("revoking", ProviderTransientError), ("revoke_failed", ProviderConfigError)],
)
def test_an_old_credential_makes_room_first(outcome, error):
    active, stuck = _credential("active", 2), _credential("revoking", 1)
    rotating_secret = MagicMock(provider="aws")
    rotating_secret.credentials.filter.return_value.order_by.return_value = [stuck, active]

    def revoke(credential_id, **kwargs):
        assert kwargs["reason"] == "credential_limit"
        stuck.status = outcome

    with patch.object(engine, "revoke_credential", side_effect=revoke) as revoke_credential, patch.object(
        engine, "_cancel_job"
    ):
        result = engine._free_credential_slot(rotating_secret, actor_kwargs={})

    assert revoke_credential.call_args.args == (stuck.id,)
    if error:
        assert type(result) is error
        assert "AWS denied the request" in result.user_message
    else:
        assert result is None


def test_providers_without_a_limit_mint_straight_away():
    rotating_secret = MagicMock(provider="openai")
    with patch.object(engine, "revoke_credential") as revoke_credential:
        assert engine._free_credential_slot(rotating_secret, actor_kwargs={}) is None
    revoke_credential.assert_not_called()


def test_a_failed_first_mint_removes_what_it_created():
    rotating_secret = MagicMock(provider="aws", authentication_id="cred-1", config=CREATE, id="rs-1")
    model = MagicMock()
    model.objects.select_for_update.return_value.get.return_value = rotating_secret
    with patch.object(engine.apps, "get_model", return_value=model), patch.object(
        engine, "transaction"
    ), patch.object(
        engine, "_mint_once", side_effect=ProviderTransientError("busy", user_message="busy")
    ), patch.object(engine, "decrypt_credentials", return_value=ROOT), patch.object(
        AWSProvider,
        "teardown",
        side_effect=[{"deleted": True}, ProviderTransientError("busy", user_message="busy")],
    ) as teardown, patch.object(engine.teardown_rotating_secret, "delay") as retry:
        with pytest.raises(ProviderTransientError):
            engine.perform_initial_rotation(rotating_secret, actor_kwargs={})
        teardown.assert_called_once_with(ROOT, CREATE, caller_id="rs-1")
        retry.assert_not_called()

        with pytest.raises(ProviderTransientError):
            engine.perform_initial_rotation(rotating_secret, actor_kwargs={})
        assert retry.call_args.kwargs["caller_id"] == "rs-1"


@pytest.mark.parametrize(
    ("provider", "config", "account", "in_use"),
    [
        ("aws", {"user_mode": "existing", "user_name": "ci"}, ACCOUNT, True),
        ("aws_ses_smtp", {"user_mode": "create", "new_user_name": "CI"}, ACCOUNT, True),
        ("aws", {"user_mode": "existing", "user_name": "ci"}, OTHER_ACCOUNT, False),
        ("aws", {"user_mode": "existing", "user_name": "deploy"}, ACCOUNT, False),
        ("openai", {"project_id": "p"}, ACCOUNT, False),
    ],
)
def test_two_rotating_secrets_cant_share_a_user(provider, config, account, in_use):
    other = SimpleNamespace(provider="aws", config={"user_mode": "existing", "user_name": "ci"})
    model = MagicMock()
    model.objects.filter.return_value.exclude.return_value = [other]
    with patch.object(utils.apps, "get_model", return_value=model), patch.object(
        utils, "rotated_account", return_value=ACCOUNT
    ), patch.object(aws, "account_of", return_value=account):
        assert utils.target_in_use("org", ROOT, provider, config) is in_use


@pytest.mark.parametrize("provider", ["aws", "aws_elasticache"])
def test_credentials_for_another_account_are_refused(provider):
    module = aws if provider == "aws" else aws_elasticache
    with patch.object(utils, "rotated_account", return_value=ACCOUNT), patch.object(
        module, "account_of", return_value=OTHER_ACCOUNT
    ):
        with pytest.raises(ProviderConfigError) as exc:
            utils.check_account(MagicMock(provider=provider), ROOT)
    assert f"Use credentials for account {ACCOUNT}" in exc.value.user_message


@pytest.mark.parametrize(("status", "settled"), [("modifying", False), ("active", True)])
def test_elasticache_is_settled_once_the_user_is_active(status, settled):
    ec = MagicMock()
    ec.describe_users.return_value = {"Users": [{"Status": status}]}
    with patch.object(aws_elasticache, "client", return_value=ec):
        assert AWSElastiCacheProvider.is_settled(ROOT, EC_CREATE) is settled
    # Deleting a rotating secret checks this too, and mustn't add its user back.
    ec.modify_user_group.assert_not_called()


def test_a_new_elasticache_user_joins_a_busy_group_once_it_can():
    group = {"UserIds": ["default"]}
    ec = MagicMock()
    ec.describe_user_groups.return_value = {"UserGroups": [group]}
    ec.modify_user_group.side_effect = _error("InvalidUserGroupState")
    with patch.object(aws_elasticache, "client", return_value=ec):
        assert AWSElastiCacheProvider.finish_mint(ROOT, EC_CREATE) is False

        ec.modify_user_group.side_effect = None
        assert AWSElastiCacheProvider.finish_mint(ROOT, EC_CREATE) is False

        group["UserIds"].append(EC_CREATE["new_user_id"])
        assert AWSElastiCacheProvider.finish_mint(ROOT, EC_CREATE) is True
    assert ec.modify_user_group.call_count == 2


def test_existing_keys_say_when_they_were_last_used(iam):
    used_at = datetime(2026, 12, 1, tzinfo=timezone.utc)
    iam.list_access_keys.return_value = {
        "AccessKeyMetadata": [
            {"AccessKeyId": "AKIAUSED", "Status": "Active", "CreateDate": used_at},
            {"AccessKeyId": "AKIADENIED", "Status": "Inactive", "CreateDate": used_at},
        ]
    }
    iam.get_access_key_last_used.side_effect = [
        {
            "AccessKeyLastUsed": {
                "LastUsedDate": used_at,
                "ServiceName": "s3",
                "Region": "us-east-1",
            }
        },
        _error("AccessDenied"),
    ]

    used, denied = AWSProvider.existing_credentials(ROOT, EXISTING)

    assert used.id == f"{ACCOUNT}:phase-mailer:AKIAUSED"
    assert (used.last_used_at, used.last_used_by) == (used_at, "s3 in us-east-1")
    # Not the same as a key that was never used.
    assert (denied.last_used_at, denied.last_use_known) == (None, False)
    assert denied.is_active is False


def test_the_key_phase_signs_in_with_is_never_offered(iam):
    iam.list_access_keys.return_value = {
        "AccessKeyMetadata": [{"AccessKeyId": ROOT["access_key_id"], "Status": "Active"}]
    }
    with pytest.raises(ProviderConfigError) as exc:
        AWSProvider.existing_credentials(ROOT, EXISTING)
    assert "service credentials" in exc.value.user_message


@pytest.mark.parametrize("config", [EXISTING, CREATE])
def test_another_rotating_secrets_user_is_refused_before_a_key_is_touched(iam, config):
    iam.list_user_tags.return_value = {"Tags": THEIRS}
    with pytest.raises(ProviderConfigError, match="belongs to another"):
        AWSProvider.existing_credentials(ROOT, config, caller_id="rs-1")
    iam.list_access_keys.assert_not_called()


def test_only_keys_found_on_the_user_are_taken_over():
    found = [ExistingCredential(id=key, name=key) for key in ("now", "later", "not-asked")]
    model = MagicMock()
    model.objects.create.return_value.status = model.REVOKED
    with patch.object(engine, "untracked_credentials", return_value=found), patch.object(
        engine.apps, "get_model", return_value=model
    ), patch.object(engine, "revoke_credential") as revoke_credential:
        engine.take_over(
            MagicMock(), {"now": True, "later": False, "another-users": True}, actor_kwargs={}
        )

    created = [call.kwargs for call in model.objects.create.call_args_list]
    assert [c["provider_credential_id"] for c in created] == ["now", "later"]
    assert {c["status"] for c in created} == {model.EXTERNAL}
    revoke_credential.assert_called_once()


def test_deleting_a_rotating_secret_leaves_keys_phase_didnt_make():
    rotating_secret = MagicMock()
    with patch.object(engine, "cancel_rotation_jobs"), patch.object(engine, "queue_teardown"):
        RotatingSecret.delete(rotating_secret)

    revoked = rotating_secret.credentials.filter.call_args.kwargs["status__in"]
    assert RotatingSecretCredential.ACTIVE in revoked
    assert RotatingSecretCredential.EXTERNAL not in revoked
