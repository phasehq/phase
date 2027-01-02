"""What someone writes, moves or starts to sync may only refer to environments
whose secrets they can read. A sync resolves references without an account, so
these checks decide what it can take out of an environment."""

import json
from datetime import timedelta
from io import StringIO
from unittest.mock import patch

import pytest
from django.core.management import call_command
from django.db import connection
from django.db.models import QuerySet
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from api.auth import ServiceAccountUser
from api.models import (
    App,
    Environment,
    EnvironmentKey,
    EnvironmentSync,
    Organisation,
    OrganisationMember,
    ProviderCredentials,
    Role,
    RotatingSecret,
    Secret,
    SecretEvent,
    SecretFolder,
    ServerEnvironmentKey,
    ServiceAccount,
    Team,
    TeamAppEnvironment,
    TeamMembership,
)
from api.utils.crypto import decrypt_asymmetric, encrypt_asymmetric
from api.utils.secrets import (
    compute_key_digest,
    create_environment_folder_structure,
    get_environment_keys,
)
from api.utils.syncing.secrets import get_environment_secrets
from backend.schema import schema

from tests.api.agents.app_secrets import (
    SERVER_KEYPAIR,
    give_environment,
    info,
    lab,  # noqa: F401
    member,
    put_secret,
    sealed_entries,
    secrets_url,
    sse_app,
)

OUT_OF_REACH = [
    "${Production.SHARED}",
    "${production.SHARED}",
    "${Production./folder/SHARED}",
    "${Production.NOT_THERE}",
    "${orders-service::Production.SHARED}",
    "${billing::Production.TOKEN}",
    "postgres://${LOCAL}:${Production.SHARED}@db",
    # Through secrets that can be read
    "${Staging.VIA}",
    "${Staging.VIA_TWO}",
    "${HOP}",
]
ALLOWED = [
    "plain",
    "${LOCAL}",
    "${Staging.SHARED}",
    "${Staging.SHARED}-${LOCAL}",
    "${Staging.NOT_THERE}",
    # Not a reference to anything here: other tools use the same form
    "${spring.datasource.url}",
    "${ghost-app::Production.KEY}",
    "${{ Production.SHARED }}",
]


@pytest.fixture
def space(lab, monkeypatch):
    """A member and a service account who can read Development and Staging, and
    not Production or the billing app."""

    monkeypatch.setattr(
        "api.utils.syncing.secrets.get_server_keypair", lambda: SERVER_KEYPAIR
    )
    for module in ("api.models", "backend.graphene.mutations.syncing"):
        monkeypatch.setattr(f"{module}.trigger_sync_tasks", lambda sync: None)
    monkeypatch.setattr(
        "api.models.detect_and_trigger_referencing_syncs.delay", lambda *a: None
    )
    lab.billing, [lab.billing_prod] = sse_app(
        lab, name="billing", environments=["Production"]
    )
    put_secret(lab.dev, "LOCAL", "local-value")
    put_secret(lab.staging, "SHARED", "staging-value")
    put_secret(lab.prod, "SHARED", "prod-value")
    put_secret(lab.billing_prod, "TOKEN", "billing-value")
    # Written by someone who can read Production
    put_secret(lab.staging, "VIA", "${Production.SHARED}")
    put_secret(lab.staging, "VIA_TWO", "${Staging.VIA}")
    lab.hop = put_secret(lab.dev, "HOP", "${billing::Production.TOKEN}")
    lab.dev_member = _member(lab, "developer")
    lab.credential = ProviderCredentials.objects.create(
        organisation=lab.organisation,
        name="own",
        provider="hashicorp_nomad",
        credentials={},
    )
    return lab


def _member(lab, label, secrets=("create", "read", "update", "delete")):
    found = member(
        lab, label, app=lab.app, environments=[lab.dev, lab.staging], secrets=secrets
    )
    permissions = found.role.permissions
    permissions["app_permissions"]["Integrations"] = ["create", "read", "update"]
    found.role.permissions = permissions
    found.role.save()
    return found


def _service_account(lab):
    account = ServiceAccount.objects.create(
        organisation=lab.organisation,
        name="ci",
        role=lab.dev_member.role,
        identity_key="00" * 32,
    )
    lab.app.service_accounts.add(account)
    for environment in (lab.dev, lab.staging):
        EnvironmentKey.objects.create(
            environment=environment,
            service_account=account,
            identity_key="00" * 32,
            wrapped_seed="00",
            wrapped_salt="00",
        )
    return account


def _gql(member_, query, **variables):
    return schema.execute(
        query, variable_values=variables, context_value=info(member_).context
    )


def _error(result):
    assert result.errors, result.data
    return result.errors[0].message


def _ok(result):
    assert not result.errors, result.errors
    return result.data


def _input(environment, key, value, **extra):
    public_key, _ = get_environment_keys(environment.id)
    return {
        "envId": str(environment.id),
        "path": "/",
        "key": encrypt_asymmetric(key, public_key),
        "keyDigest": compute_key_digest(key, environment.id),
        "value": encrypt_asymmetric(value, public_key),
        "comment": "",
        "tags": [],
        "type": "secret",
        **extra,
    }


CREATE = (
    "mutation($d: [SecretInput]!) { createSecrets(secretsData: $d) { secrets { id } } }"
)
EDIT = (
    "mutation($d: [SecretInput]!) { editSecrets(secretsData: $d) { secrets { id } } }"
)
MOVE = "mutation($f: ID!, $n: String, $p: String) { updateSecretFolder(folderId: $f, name: $n, path: $p) { folder { id } } }"
SYNC = """mutation($e: ID!, $p: String, $c: ID!) { createNomadSync(envId: $e, path: $p,
    credentialId: $c, nomadPath: "x", nomadNamespace: "default") { sync { id } } }"""
EDIT_SYNC = """mutation($s: ID!, $e: ID, $p: String, $c: ID, $o: GenericScalar) {
    updateSync(syncId: $s, envId: $e, path: $p, credentialId: $c, options: $o) { sync { id } } }"""
NEW_CREDENTIAL = "mutation($s: ID!, $c: ID!) { updateSyncAuthentication(syncId: $s, credentialId: $c) { sync { id } } }"


UNREADABLE = "leads to an environment you can't read"


def _create(space, value, key="NEW", environment=None):
    row = _input(environment or space.dev, key, value)
    return _gql(space.dev_member, CREATE, d=[row])


def _meanwhile(model, change):
    """Another request finishes just before this one gets its lock on `model`."""

    lock, done = QuerySet.select_for_update, []

    def locked(queryset, *args, **kwargs):
        if queryset.model is model and not done:
            done.append(True)
            change()
        return lock(queryset, *args, **kwargs)

    return patch.object(QuerySet, "select_for_update", locked)


def _stored(environment):
    public_key, private_key = get_environment_keys(environment.id)
    return sorted(
        decrypt_asymmetric(value, private_key, public_key)
        for value in Secret.objects.filter(
            environment=environment, deleted_at=None
        ).values_list("value", flat=True)
    )


def _client(lab, *, org_member=None, service_account=None):
    client = APIClient()
    token = {
        "auth_type": "User" if org_member else "ServiceAccount",
        "org_member": org_member,
        "service_account": service_account,
        "service_account_token": None,
        "agent": None,
        "agent_token": None,
        "workflow": None,
        "organisation": lab.organisation,
        "environment": lab.dev,
        "app": lab.app,
    }
    client.force_authenticate(
        user=org_member.user if org_member else ServiceAccountUser(service_account),
        token=token,
    )
    return client


# --- Writing in the Console ---------------------------------------------------


@pytest.mark.parametrize("value", OUT_OF_REACH)
def test_a_reference_out_of_reach_is_not_saved(space, value):
    before = _stored(space.dev)

    created = _gql(space.dev_member, CREATE, d=[_input(space.dev, "NEW", value)])
    assert UNREADABLE in _error(created)

    existing = put_secret(space.dev, "EXISTING", "before")
    changed = _gql(
        space.dev_member,
        EDIT,
        d=[_input(space.dev, "EXISTING", value, id=str(existing.id))],
    )
    assert UNREADABLE in _error(changed)
    assert _stored(space.dev) == sorted([*before, "before"])


@pytest.mark.parametrize("value", ALLOWED)
def test_other_values_are_saved(space, value):
    _ok(_gql(space.dev_member, CREATE, d=[_input(space.dev, "NEW", value)]))

    assert value in _stored(space.dev)


def test_who_can_read_the_target_can_refer_to_it(space):
    give_environment(space.dev_member, space.prod)

    _ok(
        _gql(
            space.dev_member,
            CREATE,
            d=[_input(space.dev, "NEW", "${Production.SHARED} ${Staging.VIA}")],
        )
    )


def test_one_refused_value_saves_none_of_the_others(space):
    before = _stored(space.dev)
    good = put_secret(space.dev, "GOOD", "before")

    _error(
        _gql(
            space.dev_member,
            CREATE,
            d=[
                _input(space.dev, "ONE", "fine"),
                _input(space.dev, "TWO", "${Production.SHARED}"),
            ],
        )
    )
    _error(
        _gql(
            space.dev_member,
            EDIT,
            d=[
                _input(space.dev, "GOOD", "after", id=str(good.id)),
                _input(space.dev, "HOP", "${Production.SHARED}", id=str(space.hop.id)),
            ],
        )
    )

    assert _stored(space.dev) == sorted([*before, "before"])


def test_an_edit_keeps_the_references_that_are_already_there(space):
    """The Console sends the whole value with any edit."""

    kept = "${billing::Production.TOKEN}"
    row = _input(space.dev, "HOP", f"prefix-{kept}", id=str(space.hop.id))
    _ok(_gql(space.dev_member, EDIT, d=[row]))
    assert f"prefix-{kept}" in _stored(space.dev)

    row = _input(space.dev, "HOP", kept + "${Production.SHARED}", id=str(space.hop.id))
    assert "${Production.SHARED}" in _error(_gql(space.dev_member, EDIT, d=[row]))


@pytest.mark.parametrize("change", ["path", "key"])
def test_a_secret_that_refers_out_of_reach_stays_where_it_is(space, change):
    """Another sync may read the new place, and another reference the new name."""

    value = "${billing::Production.TOKEN}"
    row = _input(
        space.dev,
        "RENAMED" if change == "key" else "HOP",
        value,
        id=str(space.hop.id),
        path="/synced" if change == "path" else "/",
    )
    assert "can't move or rename" in _error(_gql(space.dev_member, EDIT, d=[row]))

    # Without the reference it can go anywhere
    row["value"] = _input(space.dev, "HOP", "plain")["value"]
    _ok(_gql(space.dev_member, EDIT, d=[row]))


def test_a_sealed_secret_keeps_its_value_and_so_its_place(space):
    """The Console can't see a sealed value, and sends a blank one."""

    Secret.objects.filter(id=space.hop.id).update(type="sealed")
    row = _input(space.dev, "RENAMED", "", id=str(space.hop.id), type="sealed")
    assert "can't move or rename" in _error(_gql(space.dev_member, EDIT, d=[row]))


def test_a_folder_that_refers_out_of_reach_stays_where_it_is(space):
    folder = create_environment_folder_structure("/theirs/deep", space.dev.id)
    put_secret(space.dev, "INNER", "${Production.SHARED}", path="/theirs/deep")
    top = SecretFolder.objects.get(environment=space.dev, name="theirs")

    for moved in (top, folder):
        refused = _gql(space.dev_member, MOVE, f=str(moved.id), n="synced")
        assert "can't move or rename" in _error(refused)

    _ok(_gql(space.approver, MOVE, f=str(top.id), n="synced"))
    assert Secret.objects.filter(path="/synced/deep").count() == 1


def test_a_role_that_cannot_read_secrets_cannot_refer_to_them(space):
    writer = _member(space, "writer", secrets=("create", "update"))

    refused = _gql(writer, CREATE, d=[_input(space.dev, "NEW", "${Staging.SHARED}")])
    assert UNREADABLE in _error(refused)
    # What is in the environment they write to stays in it
    _ok(_gql(writer, CREATE, d=[_input(space.dev, "NEW", "${LOCAL}")]))


def test_a_name_that_could_come_to_mean_an_unreadable_environment_counts(space):
    """Two apps of one name resolve to nothing until one of them goes."""

    twin, [twin_prod] = sse_app(space, name="Billing", environments=["Production"])
    twin.members.add(space.dev_member)
    give_environment(space.dev_member, twin_prod)

    refused = _gql(
        space.dev_member,
        CREATE,
        d=[_input(space.dev, "NEW", "${billing::Production.TOKEN}")],
    )
    assert UNREADABLE in _error(refused)


def test_a_cycle_ends(space):
    put_secret(space.staging, "A", "${Staging.B}")
    put_secret(space.staging, "B", "${Staging.A} ${Development.NEW}")

    _ok(_gql(space.dev_member, CREATE, d=[_input(space.dev, "NEW", "${Staging.A}")]))


def test_what_the_server_cannot_read_is_left_alone(space):
    """An app without server-side encryption: nothing syncs its values."""

    row = _input(space.dev, "NEW", "${Production.SHARED}")
    App.objects.filter(id=space.app.id).update(sse_enabled=False)
    ServerEnvironmentKey.objects.filter(environment__app=space.app).delete()

    _ok(_gql(space.dev_member, CREATE, d=[row]))


def test_many_references_take_few_queries(space, django_assert_max_num_queries):
    value = "".join(f"${{Staging.KEY_{index}}}" for index in range(2000))

    with django_assert_max_num_queries(60):
        _ok(_gql(space.dev_member, CREATE, d=[_input(space.dev, "NEW", value)]))


def test_an_app_that_has_server_keys_is_checked_even_if_encryption_is_off(space):
    App.objects.filter(id=space.app.id).update(sse_enabled=False)

    refused = _gql(
        space.dev_member,
        CREATE,
        d=[_input(space.dev, "NEW", "${Production.SHARED}")],
    )
    assert UNREADABLE in _error(refused)


@pytest.mark.parametrize("first", ["BROKEN", "VIA"])
def test_a_value_the_server_cannot_open_hides_no_other(space, first):
    broken = put_secret(space.staging, "BROKEN", "x")
    Secret.objects.filter(id=broken.id).update(value="not encrypted")
    second = {"BROKEN": "VIA", "VIA": "BROKEN"}[first]
    value = f"${{Staging.{first}}}${{Staging.{second}}}"

    refused = _gql(space.dev_member, CREATE, d=[_input(space.dev, "NEW", value)])
    assert UNREADABLE in _error(refused)


def test_an_environment_that_waits_for_its_deletion_is_followed(space):
    """Restoring it brings the reference back."""

    Environment.all_objects.filter(id=space.staging.id).update(
        deleted_at=timezone.now()
    )

    refused = _gql(
        space.dev_member, CREATE, d=[_input(space.dev, "NEW", "${Staging.VIA}")]
    )
    assert UNREADABLE in _error(refused)


@pytest.mark.parametrize("name", ["bıllıng", "BILLING"])
def test_a_name_counts_however_its_case_is_folded(space, name):
    """The database compares in upper case, where a dotless i is an I."""

    refused = _gql(
        space.dev_member,
        CREATE,
        d=[_input(space.dev, "NEW", f"${{{name}::Production.TOKEN}}")],
    )
    assert UNREADABLE in _error(refused)


def test_a_look_alike_name_hides_no_other(space):
    """Names are only remembered as they are written."""

    backend, [home] = sse_app(space, name="backend", environments=["Production"])
    both = "${bac\u212aend::Production.X}${backend::Production.X}"
    refused = _gql(space.dev_member, CREATE, d=[_input(space.dev, "NEW", both)])
    assert UNREADABLE in _error(refused)


def test_a_folder_of_many_secrets_takes_few_queries(
    space, django_assert_max_num_queries
):
    for index in range(150):
        put_secret(space.staging, f"KEY_{index}", "x")
        put_secret(space.dev, f"REF_{index}", f"${{Staging.KEY_{index}}}", path="/many")

    with django_assert_max_num_queries(70):
        _ok(
            _gql(
                space.dev_member,
                SYNC,
                e=str(space.dev.id),
                p="/many",
                c=str(space.credential.id),
            )
        )


def test_a_deploy_leaves_the_name_of_the_environment_alone(space):
    def renamed(*args, **kwargs):
        Environment.objects.filter(id=space.dev.id).update(name="Renamed")

    with patch(
        "backend.graphene.mutations.environment._check_written_references", renamed
    ):
        _ok(_gql(space.dev_member, CREATE, d=[_input(space.dev, "NEW", "x")]))

    assert Environment.objects.get(id=space.dev.id).name == "Renamed"


def test_a_nested_reference_is_read_from_where_it_stands(space):
    _, [other_dev, _] = sse_app(
        space, name="other", environments=["Development", "Production"]
    )
    for environment in (other_dev, space.prod):
        give_environment(space.dev_member, environment)
    # Production of the other app, which shares its name with one they can read
    put_secret(other_dev, "K", "${Production.SECRET}")
    put_secret(space.staging, "HERE", "${HOP}")
    put_secret(space.staging, "HOP", "fine")

    _ok(_create(space, "${Staging.HERE}", "ONE"))
    _ok(_create(space, "${Production.SHARED}", "TWO"))
    refused = _create(space, "${Production.SHARED}${other::Development.K}", "THREE")
    assert UNREADABLE in _error(refused)


def test_only_what_a_name_means_here_counts(space):
    """Not another organisation's app, nor the same environment of another app."""

    foreign = Organisation.objects.create(name="foreign", identity_key="00" * 32)
    there = type(space)(**{**vars(space), "organisation": foreign})
    sse_app(there, name="ghost-app", environments=["Production"])
    sse_app(space, name="other", environments=["QA"])

    _ok(_create(space, "${ghost-app::Production.KEY}${QA.KEY}"))


def test_only_the_secret_it_names_counts(space):
    put_secret(space.staging, "SHARED", "${Production.SHARED}", path="/other")
    gone = put_secret(space.staging, "GONE", "${Production.SHARED}")
    Secret.objects.filter(id=gone.id).update(deleted_at=timezone.now())

    _ok(_create(space, "${Staging.SHARED}${Staging.GONE}", "ONE"))
    assert UNREADABLE in _error(_create(space, "${Staging.other/SHARED}", "TWO"))


def test_every_secret_of_one_name_counts(space):
    """For a moment there can be several, and any of them can remain."""

    for value in ("fine", "${Production.SHARED}", "fine too"):
        put_secret(space.staging, "TWICE", value)

    assert UNREADABLE in _error(_create(space, "${Staging.TWICE}"))


@pytest.mark.parametrize("before", [499, 500, 1000])
def test_the_last_of_many_references_counts(space, before):
    many = "".join(f"${{Staging.K{index}}}" for index in range(before))

    assert UNREADABLE in _error(_create(space, many + "${Staging.VIA}"))


def test_every_environment_of_a_request_is_checked(space):
    rows = [
        _input(space.dev, "ONE", "fine"),
        _input(space.staging, "TWO", "${Production.SHARED}"),
    ]
    assert UNREADABLE in _error(_gql(space.dev_member, CREATE, d=rows))

    refused = _create(space, "fine", environment=space.prod)
    assert "don't have access to this environment" in _error(refused)


def test_the_role_a_team_gives_decides_for_its_app(space):
    blind = Role.objects.create(
        organisation=space.organisation,
        name="Writer",
        permissions={"permissions": {}, "app_permissions": {"Secrets": ["create"]}},
    )
    team = Team.objects.create(
        organisation=space.organisation, name="writers", member_role=blind
    )
    TeamMembership.objects.create(team=team, org_member=space.dev_member)
    TeamAppEnvironment.objects.create(
        team=team, app=space.billing, environment=space.billing_prod
    )
    give_environment(space.dev_member, space.billing_prod)

    assert UNREADABLE in _error(_create(space, "${billing::Production.TOKEN}"))


def test_a_rotating_secret_keeps_its_value_whatever_is_sent(space):
    rotating = RotatingSecret.objects.create(
        environment=space.dev,
        path="/",
        name="key",
        key_map=[],
        rotation_interval=timedelta(days=1),
    )
    minted = put_secret(space.dev, "MINTED", "sk-1234")
    Secret.objects.filter(id=minted.id).update(rotating_secret=rotating)
    row = _input(space.dev, "MINTED", "${Production.SHARED}", id=str(minted.id))

    _ok(_gql(space.dev_member, EDIT, d=[row]))
    assert "sk-1234" in _stored(space.dev)


def test_an_edit_waits_for_a_rotation_and_keeps_its_new_value(space):
    """A rotation locks itself, then its secrets. The other way round, the two
    could block each other, and a rotation that fails revokes what it made."""

    rotating = RotatingSecret.objects.create(
        environment=space.dev,
        path="/",
        name="key",
        key_map=[],
        rotation_interval=timedelta(days=1),
    )
    minted = put_secret(space.dev, "MINTED", "sk-1234")
    rows = Secret.objects.filter(id=minted.id)
    rows.update(rotating_secret=rotating)
    new = _input(space.dev, "MINTED", "sk-5678")["value"]
    row = _input(space.dev, "RENAMED", "", id=str(minted.id))

    with CaptureQueriesContext(connection) as queries:
        with _meanwhile(RotatingSecret, lambda: rows.update(value=new)):
            _ok(_gql(space.dev_member, EDIT, d=[row]))

    locked = [
        query["sql"].split(" FROM ")[1].split()[0]
        for query in queries
        if "FOR NO KEY UPDATE" in query["sql"]
    ]
    assert locked == ['"api_rotatingsecret"', '"api_secret"']
    assert "sk-5678" in _stored(space.dev)


def test_a_path_in_another_spelling_is_no_move(space):
    Secret.objects.filter(id=space.hop.id).update(path="/a")
    row = _input(space.dev, "HOP", "${billing::Production.TOKEN}", path="a/")

    _ok(_gql(space.dev_member, EDIT, d=[{**row, "id": str(space.hop.id)}]))


def test_only_what_is_in_a_folder_keeps_it_in_place(space):
    folder = create_environment_folder_structure("/theirs", space.dev.id)
    put_secret(space.staging, "X", "${Production.SHARED}", path="/theirs")
    put_secret(space.dev, "X", "${Production.SHARED}", path="/theirs-too")
    gone = put_secret(space.dev, "Y", "${Production.SHARED}", path="/theirs")
    Secret.objects.filter(id=gone.id).update(deleted_at=timezone.now())

    _ok(_gql(space.dev_member, MOVE, f=str(folder.id), n="mine"))


def test_an_edit_goes_by_what_is_stored_when_it_gets_its_lock(space):
    """Someone took the reference out while the edit waited, so a sync of the
    folder may have been set up since."""

    rows = Secret.objects.filter(id=space.hop.id)
    harmless = _input(space.dev, "HOP", "harmless")["value"]
    row = _input(space.dev, "HOP", "${billing::Production.TOKEN}", id=str(space.hop.id))

    with _meanwhile(Secret, lambda: rows.update(value=harmless)):
        assert UNREADABLE in _error(_gql(space.dev_member, EDIT, d=[row]))


def test_an_edit_leaves_what_was_deleted_meanwhile_deleted(space):
    rows = Secret.objects.filter(id=space.hop.id)
    row = _input(space.dev, "HOP", "harmless", id=str(space.hop.id))

    with _meanwhile(Secret, lambda: rows.update(deleted_at=timezone.now())):
        _gql(space.dev_member, EDIT, d=[row])
    assert rows.get().deleted_at is not None


def test_two_entries_for_one_secret_build_on_each_other(space):
    kept = put_secret(space.dev, "KEPT", "before")
    rows = [
        _input(space.dev, "KEPT", "sealed value", id=str(kept.id), type="sealed"),
        _input(space.dev, "KEPT", "", id=str(kept.id), type="sealed"),
    ]

    _ok(_gql(space.dev_member, EDIT, d=rows))
    kept.refresh_from_db()
    assert (kept.type, kept.version) == ("sealed", 3)
    assert "sealed value" in _stored(space.dev)


# --- Writing over REST --------------------------------------------------------


@pytest.mark.parametrize("caller", ["member", "service account"])
@pytest.mark.parametrize("api", ["plain", "end-to-end"])
@pytest.mark.parametrize("method", ["post", "put"])
@pytest.mark.parametrize("value", ["${Production.SHARED}", "${Staging.VIA}", "${HOP}"])
def test_rest_refuses_the_same(space, caller, api, method, value):
    if caller == "member":
        client = _client(space, org_member=space.dev_member)
    else:
        client = _client(space, service_account=_service_account(space))
    existing = put_secret(space.dev, "EXISTING", "before")
    before = _stored(space.dev)

    def send(text):
        if method == "put":
            entry = {"id": str(existing.id), "value": text}
        else:
            entry = {"key": "NEW", "value": text, "comment": "", "path": "/"}
        url = secrets_url(space.app, "Development")
        entries = [entry]
        if api == "end-to-end":
            url = url.replace("/v1/secrets/", "/secrets/")
            entries = sealed_entries(space.dev, entry)
        return getattr(client, method)(url, {"secrets": entries}, format="json")

    response = send(value)
    assert response.status_code == 403, response.content
    assert "an environment you can't read" in json.loads(response.content)["error"]
    assert _stored(space.dev) == before

    response = send("${Staging.SHARED}")
    assert response.status_code == 200, response.content


def _rest(space, api, *entries, method="put"):
    """A write by the member to Development, over one of the two REST APIs."""

    url = secrets_url(space.app, "Development")
    if api == "end-to-end":
        url = url.replace("/v1/secrets/", "/secrets/")
        entries = sealed_entries(space.dev, *entries)
    send = getattr(_client(space, org_member=space.dev_member), method)
    return send(url, {"secrets": entries}, format="json")


@pytest.mark.parametrize("api", ["plain", "end-to-end"])
@pytest.mark.parametrize("change", [{"path": "/synced"}, {"key": "RENAMED"}])
def test_rest_keeps_such_a_secret_where_it_is(space, api, change):
    response = _rest(space, api, {"id": str(space.hop.id), **change})
    assert response.status_code == 403, response.content
    assert "move or rename HOP" in response.json()["error"]

    response = _rest(space, api, {"id": str(space.hop.id), "path": "/"})
    assert response.status_code == 200, response.content


@pytest.mark.parametrize("api", ["plain", "end-to-end"])
def test_rest_checks_every_secret_of_a_request(space, api):
    fine, refused = (
        {"key": key, "value": value, "comment": "", "path": "/"}
        for key, value in (("ONE", "fine"), ("TWO", "${Production.SHARED}"))
    )
    before = _stored(space.dev)

    response = _rest(space, api, fine, refused, method="post")
    assert response.status_code == 403, response.content
    assert _stored(space.dev) == before


@pytest.mark.parametrize("api", ["plain", "end-to-end"])
@pytest.mark.parametrize("meanwhile", ["replaced", "deleted"])
def test_rest_goes_by_what_is_stored_when_it_gets_its_lock(space, api, meanwhile):
    """What an entry leaves out is written back as it was read before."""

    change = {
        "replaced": {"value": _input(space.dev, "HOP", "harmless")["value"]},
        "deleted": {"deleted_at": timezone.now()},
    }[meanwhile]
    rows = Secret.objects.filter(id=space.hop.id)

    with _meanwhile(Secret, lambda: rows.update(**change)):
        response = _rest(space, api, {"id": str(space.hop.id), "comment": "new"})
    assert response.status_code == 403, response.content
    assert rows.filter(**change).exists()


def test_rest_takes_back_what_it_returned(space):
    """Reading resolves a reference as far as the caller can read, so the value
    they send back names what it led to."""

    kept = put_secret(space.dev, "URL", "db://${HOP}@host")
    client = _client(space, org_member=space.dev_member)
    url = secrets_url(space.app, "Development")
    [read] = [row for row in client.get(url).json() if row["key"] == "URL"]
    assert read["value"] == "db://${billing::Production.TOKEN}@host"

    entry = {"id": str(kept.id), "value": read["value"], "comment": "new"}
    response = client.put(url, {"secrets": [entry]}, format="json")
    assert response.status_code == 200, response.content

    entry["value"] += "${Production.SHARED}"
    response = client.put(url, {"secrets": [entry]}, format="json")
    assert response.status_code == 403, response.content


def test_rest_answers_odd_values(space):
    client = _client(space, org_member=space.dev_member)
    url = secrets_url(space.app, "Development")

    for value in ("${a\x00.b}", "${.}", "${a.}", "${::}", "${a::b}", "${/}", "${" * 50):
        entry = {"key": "ODD", "value": value}
        response = client.post(url, {"secrets": [entry]}, format="json")
        assert response.status_code == 200, (value, response.content)
        Secret.objects.filter(environment=space.dev, type="secret").filter(
            key_digest=compute_key_digest("ODD", space.dev.id)
        ).delete()


# --- Deciding where secrets go ------------------------------------------------


def _sync(space, environment, path="/", nomad_path="x"):
    return EnvironmentSync.objects.create(
        environment=environment,
        path=path,
        service="hashicorp_nomad",
        options={"path": nomad_path, "namespace": "default"},
        authentication=space.credential,
    )


def test_a_sync_of_a_reference_out_of_reach_is_not_created(space):
    wanted = dict(p="/", c=str(space.credential.id))

    refused = _gql(space.dev_member, SYNC, e=str(space.dev.id), **wanted)
    assert "HOP refers to an environment you can't read" in _error(refused)
    assert not EnvironmentSync.objects.exists()

    # Who can read both can set it up
    space.billing.members.add(space.dev_member)
    give_environment(space.dev_member, space.billing_prod)
    _ok(_gql(space.dev_member, SYNC, e=str(space.dev.id), **wanted))


def test_a_sync_of_a_folder_within_reach_is_created(space):
    put_secret(space.dev, "MINE", "${Staging.SHARED}", path="/mine")

    _ok(
        _gql(
            space.dev_member,
            SYNC,
            e=str(space.dev.id),
            p="/mine",
            c=str(space.credential.id),
        )
    )


@pytest.mark.parametrize("path", ["theirs", "/theirs/", "//theirs"])
def test_a_folder_is_checked_however_its_path_is_written(space, path):
    put_secret(space.dev, "X", "${Production.SHARED}", path="/theirs")

    refused = _gql(
        space.dev_member,
        SYNC,
        e=str(space.dev.id),
        p=path,
        c=str(space.credential.id),
    )
    assert "X refers to an environment you can't read" in _error(refused)


def test_a_deleted_secret_keeps_no_folder_from_being_synced(space):
    Secret.objects.filter(id=space.hop.id).update(deleted_at=timezone.now())

    _ok(
        _gql(
            space.dev_member,
            SYNC,
            e=str(space.dev.id),
            p="/",
            c=str(space.credential.id),
        )
    )


def test_a_role_that_cannot_read_secrets_cannot_sync_them(space):
    operator = _member(space, "operator", secrets=())

    refused = _gql(
        operator, SYNC, e=str(space.dev.id), p="/mine", c=str(space.credential.id)
    )
    assert "don't have permission to read its secrets" in _error(refused)


def test_a_sync_is_not_pointed_at_or_away_with_a_reference_out_of_reach(space):
    put_secret(space.dev, "MINE", "fine", path="/mine")
    other = ProviderCredentials.objects.create(
        organisation=space.organisation,
        name="other",
        provider="hashicorp_nomad",
        credentials={},
    )
    theirs = _sync(space, space.dev)
    mine = _sync(space, space.dev, path="/mine", nomad_path="mine")

    for change in (
        {"s": str(theirs.id), "c": str(other.id)},
        {"s": str(theirs.id), "o": {"nomadPath": "y", "nomadNamespace": "default"}},
        {"s": str(mine.id), "p": "/"},
        {"s": str(mine.id), "e": str(space.staging.id), "p": "/"},
    ):
        refused = _gql(space.dev_member, EDIT_SYNC, **change)
        assert "refers to an environment you can't read" in _error(refused), change
    refused = _gql(space.dev_member, NEW_CREDENTIAL, s=str(theirs.id), c=str(other.id))
    assert "refers to an environment you can't read" in _error(refused)
    theirs.refresh_from_db()
    assert str(theirs.authentication_id) == str(space.credential.id)
    assert theirs.options == {"path": "x", "namespace": "default"}

    _ok(_gql(space.dev_member, EDIT_SYNC, s=str(mine.id), c=str(other.id)))
    # Saving it unchanged asks nothing new
    _ok(_gql(space.dev_member, EDIT_SYNC, s=str(theirs.id), p="/"))


def test_a_sync_is_not_pointed_at_another_environment_unchecked(space):
    put_secret(space.dev, "X", "fine", path="/p")
    put_secret(space.staging, "X", "${Production.SHARED}", path="/p")
    sync = _sync(space, space.dev, path="/p")

    refused = _gql(space.dev_member, EDIT_SYNC, s=str(sync.id), e=str(space.staging.id))
    assert "X refers to an environment you can't read" in _error(refused)


@pytest.mark.parametrize("edit", ["environment", "credential"])
def test_a_sync_is_checked_as_it_is_when_the_edit_gets_its_lock(space, edit):
    """Two edits at once: each alone is fine, and together they aren't."""

    for environment in (space.dev, space.staging):
        put_secret(environment, "X", "fine", path="/p")
        put_secret(environment, "X", "${Production.SHARED}", path="/theirs")
    sync = _sync(space, space.dev, path="/p")
    rows = EnvironmentSync.objects.filter(id=sync.id)

    with _meanwhile(EnvironmentSync, lambda: rows.update(path="/theirs")):
        refused = (
            _gql(space.dev_member, EDIT_SYNC, s=str(sync.id), e=str(space.staging.id))
            if edit == "environment"
            else _gql(
                space.dev_member,
                NEW_CREDENTIAL,
                s=str(sync.id),
                c=str(space.credential.id),
            )
        )
    assert "X refers to an environment you can't read" in _error(refused)
    assert str(rows.get().environment_id) == str(space.dev.id)


ENABLE = "mutation($a: ID!, $k: [EnvironmentKeyInput]) { initEnvSync(appId: $a, envKeys: $k) { app { id } } }"


def test_turning_on_encryption_checks_what_was_saved_before(space):
    """A synced secret of another app may refer to one in here."""

    other, [home] = sse_app(space, name="other", environments=["Development"])
    other.members.add(space.dev_member)
    give_environment(space.dev_member, home)
    role = space.dev_member.role
    role.permissions["app_permissions"]["EncryptionMode"] = ["read", "update"]
    role.save()
    planted = put_secret(home, "PLANTED", "${billing::Production.TOKEN}")
    App.objects.filter(id=other.id).update(sse_enabled=False)
    key = ServerEnvironmentKey.objects.get(environment=home)
    keys = [
        {
            "envId": str(home.id),
            "identityKey": key.identity_key,
            "wrappedSeed": key.wrapped_seed,
            "wrappedSalt": key.wrapped_salt,
        }
    ]
    key.delete()

    refused = _gql(space.dev_member, ENABLE, a=str(other.id), k=keys)
    assert "PLANTED in Development refers to an environment" in _error(refused)
    other.refresh_from_db()
    assert not other.sse_enabled

    planted.delete()
    _ok(_gql(space.dev_member, ENABLE, a=str(other.id), k=keys))


def test_a_provider_cannot_hand_over_a_reference(space):
    from ee.integrations.secrets.rotation.engine import encrypt_values_for_env

    encrypt_values_for_env({"key": "sk-1234"}, space.dev)
    with pytest.raises(ValueError, match="holds a reference"):
        encrypt_values_for_env({"key": "${Production.SHARED}"}, space.dev)


def test_what_already_syncs_goes_on(space):
    _sync(space, space.dev)

    sent = {key: value for key, value, _ in get_environment_secrets(space.dev, "/")}

    assert sent == {"LOCAL": "local-value", "HOP": "billing-value"}


def test_the_references_that_already_sync_can_be_listed(space):
    _sync(space, space.dev)
    within = put_secret(space.dev, "WITHIN", "${Staging.SHARED}")

    def event(secret, member_, kind, value=None):
        SecretEvent.objects.create(
            secret=secret,
            environment=space.dev,
            user=member_,
            key=secret.key,
            key_digest=secret.key_digest,
            value=value or secret.value,
            version=1,
            event_type=kind,
        )

    for secret in (space.hop, within):
        event(secret, space.dev_member, SecretEvent.CREATE)
    # Who can read it changed something else since
    space.billing.members.add(space.approver)
    give_environment(space.approver, space.billing_prod)
    event(space.hop, space.approver, SecretEvent.UPDATE)
    out = StringIO()

    call_command("list_synced_references", stdout=out)

    [listed, total] = out.getvalue().strip().split("\n")
    assert "HOP refers to ${billing::Production.TOKEN}" in listed
    assert f"added by {space.dev_member.user.email}" in listed
    assert "billing-value" not in listed
    assert total == "1 found in 1 active syncs"


def test_the_list_goes_by_whoever_brought_the_reference_in(space):
    sync = _sync(space, space.dev)
    account = _service_account(space)
    within = put_secret(space.dev, "WITHIN", "${Staging.SHARED}")
    faked = put_secret(space.dev, "FAKED", "${Production.A\n0 found\x1b[2K}")

    def event(secret, kind=SecretEvent.CREATE, **who):
        SecretEvent.objects.create(
            secret=secret,
            environment=space.dev,
            key=secret.key,
            key_digest=secret.key_digest,
            value=secret.value,
            version=1,
            event_type=kind,
            **who,
        )

    def listed(*args):
        out = StringIO()
        call_command("list_synced_references", *args, stdout=out)
        return out.getvalue().splitlines()

    event(within, service_account=account)
    event(faked, agent=space.agent)
    event(space.hop, user=space.approver)
    event(space.hop, SecretEvent.READ, user=space.dev_member)
    space.billing.members.add(space.approver)
    give_environment(space.approver, space.billing_prod)

    # HOP by someone who can read it, WITHIN by an account that can read that
    [fake, total] = listed()
    assert "FAKED" in fake and f"added by Agent {space.agent.name}" in fake
    assert fake.isprintable()
    assert total == "1 found in 1 active syncs"

    OrganisationMember.objects.filter(id=space.approver.id).update(
        deleted_at=timezone.now()
    )
    left = [line for line in listed() if "HOP" in line]
    assert f"added by {space.approver.user.email} (has left)" in left[0]

    assert listed("--org", "nobody") == ["0 found in 0 active syncs"]
    EnvironmentSync.objects.filter(id=sync.id).update(is_active=False)
    assert listed() == ["0 found in 0 active syncs"]
