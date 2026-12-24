"""AWS assume-role credentials and their External IDs."""

from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError, NoCredentialsError
from graphql import GraphQLError

from api.models import ProviderCredentials
from api.utils.crypto import decrypt_asymmetric, encrypt_asymmetric, random_key_pair
from api.utils.syncing.aws import auth as aws_auth
from api.utils.syncing.aws.auth import (
    AWSExternalIdError,
    EXTERNAL_ID_PATTERN,
    ROLE_ARN_OUTSIDE_ASSUME_ROLE_MESSAGE,
    open_external_id,
    seal_external_id,
    trusted_principal_arn,
)
from api.tasks import syncing as tasks
from backend.graphene.mutations import syncing as mutations
from backend.graphene.queries import syncing as queries
from django.core.exceptions import ValidationError
from ee.integrations.secrets.dynamic.aws import utils as dynamic_aws

ROLE = "arn:aws:iam::123456789012:role/phase-integration-1a2b3c4d"
OTHER_ROLE = "arn:aws:iam::123456789012:role/another-role"
PHASE_SESSION = "arn:aws:sts::499502749186:assumed-role/PhaseIntegrationTrustAnchor/i-0abc"
PHASE_PRINCIPAL = "arn:aws:iam::499502749186:role/PhaseIntegrationTrustAnchor"
ID_A = "a" * 64
ID_B = "b" * 64
# A trust policy that only checks some ID is sent (Null, or StringLike "*").
ANY_ID = object()


def _make_info():
    info = MagicMock()
    info.context.user.userId = "actor-1"
    return info


def _denied():
    return ClientError(
        {"Error": {"Code": "AccessDenied", "Message": "not authorized to perform sts:AssumeRole"}},
        "AssumeRole",
    )


class FakeSts:
    """STS for roles whose trust policies Phase's identity is named in.
    roles maps a role ARN to the External ID its trust policy requires, to
    ANY_ID for one that only checks an ID is there, or to None for a policy
    with no condition. Any other role is denied."""

    def __init__(self, roles=None):
        self.roles = roles or {}
        self.calls = []
        self.regions = []
        self.caller = PHASE_SESSION
        self.identity_lookups = 0

    def client(self, **kwargs):
        self.regions.append(kwargs.get("region_name"))
        return self

    def get_caller_identity(self):
        self.identity_lookups += 1
        return {"Arn": self.caller}

    def assume_role(self, **params):
        self.calls.append(params)
        role = params["RoleArn"]
        if role not in self.roles:
            raise _denied()
        required = self.roles[role]
        if required is ANY_ID and not params.get("ExternalId"):
            raise _denied()
        if required not in (None, ANY_ID) and params.get("ExternalId") != required:
            raise _denied()
        return {
            "Credentials": {"AccessKeyId": "ASIA", "SecretAccessKey": "s", "SessionToken": "t"},
            "AssumedRoleUser": {"Arn": f"{role.replace(':iam:', ':sts:')}/phase"},
        }


@pytest.fixture(autouse=True)
def no_cached_principal(monkeypatch):
    monkeypatch.setattr(aws_auth, "_principal_arn", {})


@pytest.fixture
def sts(monkeypatch):
    fake = FakeSts()
    monkeypatch.setattr(aws_auth, "get_secret", lambda key: None)
    monkeypatch.setattr(aws_auth.boto3, "client", lambda *args, **kwargs: fake.client(**kwargs))
    return fake


@pytest.fixture
def server_keys(monkeypatch):
    pk, sk = random_key_pair()
    for module in (mutations, aws_auth):
        monkeypatch.setattr(module, "get_server_keypair", lambda: (pk, sk))
    return SimpleNamespace(
        pair=(pk, sk),
        seal=lambda value: encrypt_asymmetric(value, pk.hex()),
        open=lambda value: decrypt_asymmetric(value, sk.hex(), pk.hex()),
    )


@pytest.fixture
def org(monkeypatch):
    org = MagicMock(id="org-1")
    model = MagicMock()
    model.objects.get.return_value = org
    monkeypatch.setattr(mutations, "Organisation", model)
    monkeypatch.setattr(queries, "Organisation", model)
    return org


def _allow(monkeypatch, allowed=True):
    permission = MagicMock(return_value=allowed)
    monkeypatch.setattr(mutations, "user_has_permission", permission)
    monkeypatch.setattr(mutations, "user_can_create_credential", permission)
    monkeypatch.setattr(mutations, "user_has_credential_permission", permission)
    monkeypatch.setattr(queries, "user_has_permission", permission)
    return permission


def _patch_credentials(monkeypatch, stored=None):
    monkeypatch.setattr(mutations, "require_credential_network_access", MagicMock())
    monkeypatch.setattr(mutations, "transaction", MagicMock())
    credential = MagicMock(
        provider="aws_assume_role",
        organisation_id="org-1",
        credentials=stored,
        revision="rev-1",
        save=MagicMock(),
    )
    model = MagicMock()
    model.PURPOSES = ProviderCredentials.PURPOSES
    model.objects.select_for_update.return_value.get.return_value = credential
    model.objects.create.side_effect = lambda **kwargs: SimpleNamespace(**kwargs)
    monkeypatch.setattr(mutations, "ProviderCredentials", model)
    return SimpleNamespace(credential=credential, model=model)


def _request(server_keys, role=ROLE, package=None, external_id=None):
    """What the browser sends."""
    request = {"role_arn": server_keys.seal(role), "region": server_keys.seal("us-east-1")}
    if package:
        request["sealed_external_id"] = package
    if external_id:
        request["external_id"] = server_keys.seal(external_id)
    return request


def _create(credentials):
    return mutations.CreateProviderCredentials.mutate(
        None,
        _make_info(),
        org_id="org-1",
        provider="aws_assume_role",
        name="AWS",
        credentials=credentials,
    )


def _update(credentials, name="AWS"):
    return mutations.UpdateProviderCredentials.mutate(
        None,
        _make_info(),
        credential_id="cred-1",
        expected_revision="rev-1",
        name=name,
        credentials=credentials,
    )


def _opened(server_keys, credentials):
    return {key: server_keys.open(value) for key, value in credentials.items()}


# ---- generateAwsExternalId --------------------------------------------------------


def test_generate_needs_permission_to_create_or_update_credentials(monkeypatch, org):
    _allow(monkeypatch, False)

    with pytest.raises(GraphQLError, match="permission"):
        mutations.GenerateAWSExternalId.mutate(None, _make_info(), organisation_id="org-1")


def test_generate_returns_an_id_only_this_organisation_can_save(
    monkeypatch, org, server_keys, sts
):
    _allow(monkeypatch)

    result = mutations.GenerateAWSExternalId.mutate(None, _make_info(), organisation_id="org-1")

    made = result.external_id
    assert EXTERNAL_ID_PATTERN.match(made.external_id)
    assert open_external_id(made.sealed_external_id, "org-1") == made.external_id
    with pytest.raises(AWSExternalIdError, match="different organisation"):
        open_external_id(made.sealed_external_id, "org-2")
    # The role's trust policy names the role Phase runs as, not its session.
    assert made.principal_arn == PHASE_PRINCIPAL

    mutations.GenerateAWSExternalId.mutate(None, _make_info(), organisation_id="org-1")
    assert sts.identity_lookups == 1


@pytest.mark.parametrize(
    ("caller", "principal"),
    [
        (PHASE_SESSION, PHASE_PRINCIPAL),
        (
            "arn:aws-us-gov:sts::123456789012:assumed-role/phase-console/i-1",
            "arn:aws-us-gov:iam::123456789012:role/phase-console",
        ),
        ("arn:aws:iam::123456789012:user/ops/phase", "arn:aws:iam::123456789012:user/ops/phase"),
        ("arn:aws:iam::123456789012:root", None),
        ("arn:aws:sts::123456789012:federated-user/bob", None),
        (None, None),
    ],
)
def test_the_principal_a_role_must_trust(caller, principal):
    assert trusted_principal_arn(caller) == principal


def test_no_principal_without_an_aws_identity(monkeypatch):
    client = MagicMock()
    client.get_caller_identity.side_effect = NoCredentialsError()
    monkeypatch.setattr(aws_auth, "get_secret", lambda key: None)
    monkeypatch.setattr(aws_auth.boto3, "client", lambda *args, **kwargs: client)

    assert aws_auth.phase_principal_arn() is None

    client.get_caller_identity.side_effect = None
    client.get_caller_identity.return_value = {"Arn": PHASE_SESSION}
    assert aws_auth.phase_principal_arn() == PHASE_PRINCIPAL


def test_any_signed_in_user_can_no_longer_ask_about_phases_aws_identity():
    from backend.schema import schema

    assert "validateAwsAssumeRoleAuth" not in schema.graphql_schema.query_type.fields


# ---- saving a new credential ------------------------------------------------------


def test_a_new_credential_keeps_the_id_phase_made_and_nothing_else(
    monkeypatch, org, server_keys, sts
):
    _allow(monkeypatch)
    _patch_credentials(monkeypatch)
    sts.roles = {ROLE: ID_A}

    # The request also carries an ID of its own choosing, which is ignored.
    result = _create(
        _request(server_keys, package=seal_external_id("org-1", ID_A), external_id=ID_B)
    )

    assert _opened(server_keys, result.credential.credentials) == {
        "role_arn": ROLE,
        "region": "us-east-1",
        "external_id": ID_A,
    }
    # Phase checked that the role accepts its ID, and refuses it without the
    # ID and with an ID it just made up.
    with_id, without, made_up = sts.calls
    assert with_id["ExternalId"] == ID_A
    assert without == {"RoleArn": ROLE, "RoleSessionName": "phase-external-id-check"}
    assert EXTERNAL_ID_PATTERN.match(made_up["ExternalId"])
    assert made_up["ExternalId"] != ID_A


@pytest.mark.parametrize(
    ("package", "message"),
    [
        (None, "Phase makes the External ID"),
        (lambda: seal_external_id("org-2", ID_A), "different organisation"),
        (lambda: "not-a-package", "wasn't made by this Phase instance"),
    ],
)
def test_a_new_credential_takes_no_other_id(monkeypatch, org, server_keys, sts, package, message):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch)
    sts.roles = {ROLE: ID_B}

    with pytest.raises(GraphQLError, match=message):
        _create(_request(server_keys, package=package and package(), external_id=ID_B))

    mocks.model.objects.create.assert_not_called()


def test_a_role_that_works_without_the_id_is_never_saved(monkeypatch, org, server_keys, sts):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch)
    sts.roles = {ROLE: None}

    with pytest.raises(GraphQLError, match="without its External ID"):
        _create(_request(server_keys, package=seal_external_id("org-1", ID_A)))

    mocks.model.objects.create.assert_not_called()


def test_a_role_that_only_checks_an_id_is_there_is_never_saved(
    monkeypatch, org, server_keys, sts
):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch)
    sts.roles = {ROLE: ANY_ID}

    with pytest.raises(GraphQLError, match="without its External ID"):
        _create(_request(server_keys, package=seal_external_id("org-1", ID_A)))

    mocks.model.objects.create.assert_not_called()


def test_a_role_that_does_not_exist_yet_is_not_saved(monkeypatch, org, server_keys, sts):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch)

    with pytest.raises(GraphQLError, match="Access denied"):
        _create(_request(server_keys, package=seal_external_id("org-1", ID_A)))

    mocks.model.objects.create.assert_not_called()


def test_a_role_that_cannot_be_checked_is_not_saved(monkeypatch, org, server_keys):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch)
    client = MagicMock()
    client.assume_role.side_effect = NoCredentialsError()
    monkeypatch.setattr(aws_auth, "get_secret", lambda key: None)
    monkeypatch.setattr(aws_auth.boto3, "client", lambda *args, **kwargs: client)

    with pytest.raises(GraphQLError, match="Unable to locate credentials"):
        _create(_request(server_keys, package=seal_external_id("org-1", ID_A)))

    mocks.model.objects.create.assert_not_called()


def test_a_pasted_role_arn_is_saved_as_it_was_checked(monkeypatch, org, server_keys, sts):
    _allow(monkeypatch)
    _patch_credentials(monkeypatch)
    sts.roles = {ROLE: ID_A}

    result = _create(
        _request(server_keys, role=f"  {ROLE} \n", package=seal_external_id("org-1", ID_A))
    )

    assert _opened(server_keys, result.credential.credentials)["role_arn"] == ROLE
    assert {call["RoleArn"] for call in sts.calls} == {ROLE}


# ---- credentials of other providers ------------------------------------------------


REFUSED = "Only AWS Assume Role credentials|Unknown credential fields|Unsupported integration provider"


@pytest.mark.parametrize("provider", ["aws", "aws_assume_role ", "gitlab"])
@pytest.mark.parametrize("key", ["role_arn", "external_id", "sealed_external_id"])
def test_only_an_assume_role_credential_can_name_a_role(
    monkeypatch, org, server_keys, sts, provider, key
):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch)
    request = {"region": server_keys.seal("us-east-1"), key: server_keys.seal(ROLE)}

    with pytest.raises(GraphQLError, match=REFUSED):
        mutations.CreateProviderCredentials.mutate(
            None, _make_info(), org_id="org-1", provider=provider, name="AWS", credentials=request
        )
    mocks.model.objects.create.assert_not_called()

    mocks.credential.provider = provider
    with pytest.raises(GraphQLError, match=REFUSED):
        _update(request)
    mocks.credential.save.assert_not_called()
    assert sts.calls == []


def _planted(server_keys):
    return SimpleNamespace(
        id="cred-1",
        provider="aws",
        credentials={
            "role_arn": server_keys.seal(ROLE),
            "external_id": server_keys.seal(ID_A),
            "region": server_keys.seal("us-east-1"),
        },
    )


def test_a_role_saved_under_another_provider_is_never_assumed(
    monkeypatch, server_keys, sts
):
    sts.roles = {ROLE: ID_A}
    planted = _planted(server_keys)

    # Listing secrets
    monkeypatch.setattr(queries, "get_readable_credential", lambda *args: planted)
    with pytest.raises(GraphQLError, match="isn't an AWS Assume Role credential"):
        queries.resolve_aws_secret_manager_secrets(None, _make_info(), credential_id="cred-1")

    # A sync: it fails, and says why
    runs = []
    monkeypatch.setattr(tasks, "handle_sync_event", lambda sync, run, *args: runs.append(run))
    tasks.perform_aws_sm_sync(SimpleNamespace(options={}, authentication=planted))
    assert runs[0]([]) == (False, {"message": ROLE_ARN_OUTSIDE_ASSUME_ROLE_MESSAGE})

    # A dynamic secret's lease
    with pytest.raises(ValidationError):
        dynamic_aws.create_aws_dynamic_secret_lease(
            secret=SimpleNamespace(authentication=planted, config={}),
            lease_name="lease",
            organisation_member=MagicMock(),
            ttl_seconds=60,
        )

    assert sts.calls == []


def test_an_assume_role_credential_is_still_assumed_by_a_sync(monkeypatch, server_keys):
    monkeypatch.setattr(aws_auth, "get_server_keypair", lambda: server_keys.pair)
    credential = SimpleNamespace(
        provider="aws_assume_role",
        credentials={
            "role_arn": server_keys.seal(ROLE),
            "external_id": server_keys.seal(ID_A),
            "region": server_keys.seal("us-east-1"),
        },
    )
    runs = []
    monkeypatch.setattr(tasks, "handle_sync_event", lambda sync, run, *args: runs.append(args))

    tasks.perform_aws_sm_sync(SimpleNamespace(options={}, authentication=credential))

    assert runs[0][-2:] == (ROLE, ID_A)


# ---- editing a credential ---------------------------------------------------------


def _stored(server_keys, role=ROLE, external_id=ID_A):
    stored = {"role_arn": server_keys.seal(role), "region": server_keys.seal("us-east-1")}
    if external_id:
        stored["external_id"] = server_keys.seal(external_id)
    return stored


def test_an_edit_keeps_the_stored_id(monkeypatch, org, server_keys, sts):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch, stored=_stored(server_keys))

    _update(_request(server_keys, external_id=ID_B), name="Renamed")

    assert _opened(server_keys, mocks.credential.credentials)["external_id"] == ID_A
    assert mocks.credential.name == "Renamed"
    assert sts.calls == []


def test_a_stored_id_cannot_be_replaced(monkeypatch, org, server_keys, sts):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch, stored=_stored(server_keys))
    sts.roles = {ROLE: ID_B}

    with pytest.raises(GraphQLError, match="can't be changed"):
        _update(_request(server_keys, package=seal_external_id("org-1", ID_B)))

    mocks.credential.save.assert_not_called()


def test_an_old_role_arn_is_kept_working_on_a_rename(monkeypatch, org, server_keys, sts):
    _allow(monkeypatch)
    unusual = "arn:aws:iam::123456789012:role/team~ops/phase"
    mocks = _patch_credentials(monkeypatch, stored=_stored(server_keys, role=f"{unusual} "))

    _update(_request(server_keys, role=f"{unusual} "), name="Renamed")

    assert _opened(server_keys, mocks.credential.credentials)["role_arn"] == unusual
    assert sts.calls == []


def test_a_credential_saved_without_an_id_keeps_working(monkeypatch, org, server_keys, sts):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch, stored=_stored(server_keys, external_id=None))

    _update(_request(server_keys), name="Renamed")

    assert "external_id" not in mocks.credential.credentials
    mocks.credential.save.assert_called_once()
    assert sts.calls == []


def test_a_credential_without_an_id_cannot_move_to_another_role(
    monkeypatch, org, server_keys, sts
):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch, stored=_stored(server_keys, external_id=None))

    with pytest.raises(GraphQLError, match="Generate an External ID"):
        _update(_request(server_keys, role=OTHER_ROLE))

    mocks.credential.save.assert_not_called()


def test_another_role_must_need_the_id(monkeypatch, org, server_keys, sts):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch, stored=_stored(server_keys))
    sts.roles = {OTHER_ROLE: None}

    with pytest.raises(GraphQLError, match="without its External ID"):
        _update(_request(server_keys, role=OTHER_ROLE))

    sts.roles = {OTHER_ROLE: ID_A}
    _update(_request(server_keys, role=OTHER_ROLE))
    assert _opened(server_keys, mocks.credential.credentials)["role_arn"] == OTHER_ROLE


@pytest.mark.parametrize(
    ("trust", "error"),
    [
        (ID_B, None),
        (None, "without its External ID"),
        # The trust policy still has no condition for the new ID's value.
        (ID_A, "Access denied"),
    ],
)
def test_an_id_for_a_credential_saved_without_one(
    monkeypatch, org, server_keys, sts, trust, error
):
    _allow(monkeypatch)
    mocks = _patch_credentials(monkeypatch, stored=_stored(server_keys, external_id=None))
    sts.roles = {ROLE: trust}
    request = _request(server_keys, package=seal_external_id("org-1", ID_B))

    if error:
        with pytest.raises(GraphQLError, match=error):
            _update(request)
        mocks.credential.save.assert_not_called()
    else:
        _update(request)
        assert _opened(server_keys, mocks.credential.credentials)["external_id"] == ID_B


# ---- validateAwsAssumeRoleCredentials ---------------------------------------------


def _validate(package, role=ROLE):
    return queries.resolve_validate_aws_assume_role_credentials(
        None,
        _make_info(),
        organisation_id="org-1",
        role_arn=role,
        sealed_external_id=package,
        region="us-east-1",
    )


def test_an_instance_in_another_partition_stays_in_it(monkeypatch, server_keys, sts):
    sts.caller = "arn:aws-us-gov:sts::123456789012:assumed-role/phase-console/i-1"
    monkeypatch.setattr(
        aws_auth.boto3.session, "Session", lambda: SimpleNamespace(region_name="us-gov-west-1")
    )
    assert aws_auth.phase_principal_arn() == "arn:aws-us-gov:iam::123456789012:role/phase-console"

    gov_role = "arn:aws-us-gov:iam::123456789012:role/phase-integration-1a2b3c4d"
    sts.roles = {gov_role: ID_A}
    assert aws_auth.verify_aws_role(gov_role, "us-gov-east-1", ID_A)["valid"] is True
    # Every client after the lookup, the identity check included, is in the
    # credential's region.
    assert sts.regions[0] == "us-gov-west-1"
    assert set(sts.regions[1:]) == {"us-gov-east-1"}


def test_validate_needs_permission(monkeypatch, org, server_keys, sts):
    _allow(monkeypatch, False)

    with pytest.raises(GraphQLError, match="permission"):
        _validate(seal_external_id("org-1", ID_A))

    assert sts.calls == []


def test_validate_uses_phases_id_and_reports_a_role_that_ignores_it(
    monkeypatch, org, server_keys, sts
):
    _allow(monkeypatch)
    sts.roles = {ROLE: ID_A}

    result = _validate(seal_external_id("org-1", ID_A))
    assert result["valid"] is True
    assert sts.calls[0]["ExternalId"] == ID_A

    for trust in (None, ANY_ID):
        sts.roles = {ROLE: trust}
        result = _validate(seal_external_id("org-1", ID_A))
        assert result["valid"] is False
        assert result["role_ignores_external_id"] is True

    # Another organisation's package proves nothing about this one.
    assert _validate(seal_external_id("org-2", ID_A))["valid"] is False
