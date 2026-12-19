"""An Agent reads and writes an app with server-side encryption through the
end-to-end secrets API, as it does any other app. The server seals each
environment's seed and salt to the Agent from its own copy when access is
given, and makes a copy an older grant lacks when the Agent lists or uses its
access. Writes are checked as on the plaintext API, against the values the
server opens with its own key."""

from datetime import timedelta

import pytest
from django.utils import timezone

from api.models import (
    AgentEnvironmentKey,
    AgentEvent,
    AgentRequest,
    AgentWorkflowGrant,
    Secret,
    SecretEvent,
    ServerEnvironmentKey,
)
from api.utils.agent_access import end_lapsed_access
from api.utils.crypto import (
    blake2b_digest,
    decrypt_asymmetric,
    encrypt_asymmetric,
    ed25519_pk_to_kx,
    random_hex,
)
from backend.graphene.agents.mutations import (
    GrantAgentWorkflowMutation,
    UpdateAgentAppConnectionMutation,
)

from .agent_keys import environment_key, sealed_secret
from .app_secrets import (
    app_connection,
    grant_app,
    lab,  # noqa: F401
    member,
    put_secret,
    refusal,
    token_client,
)
from .custom_connections import (
    agent_client,
    agent_private_key,
    approve,
    ask,
    filed,
    for_workflow,
    info,
)


ALLOW_ALL = {"version": 1, "default": "allow", "rules": []}
READS_ASK = {"version": 1, "default": "allow", "rules": [{"class": "read", "effect": "ask"}]}
LISTING = "/v1/agents/app-access/"
KEY_FIELDS = {"identityKey", "wrappedSalt", "wrappedSeed"}
KEY_MISSING = "agent_environment_key_missing"


def _url(app, environment_name):
    """The end-to-end secrets API, as the CLI calls it."""

    return f"/secrets/?app_id={app.id}&env={environment_name}"


def _plain_url(app, environment_name):
    return f"/v1/secrets/?app_id={app.id}&env={environment_name}"


def _held(agent):
    return sorted(
        AgentEnvironmentKey.objects.filter(agent=agent).values_list(
            "environment__name", flat=True
        )
    )


def _open(lab, wrapped):
    public_key, private_key = agent_private_key(lab.agent)
    return decrypt_asymmetric(wrapped, private_key, public_key)


def _servers_copy(lab, environment):
    """The Agent's copy, checked to open to the environment's own seed and salt."""

    copy = AgentEnvironmentKey.objects.get(agent=lab.agent, environment=environment)
    assert copy.identity_key == environment.identity_key
    assert (_open(lab, copy.wrapped_seed), _open(lab, copy.wrapped_salt)) == (
        environment.seed,
        environment.salt,
    )
    return copy


def _grant(lab, connection, **options):
    return GrantAgentWorkflowMutation.mutate(
        None,
        lab.approver_info,
        workflow_id=lab.workflow.id,
        connection_id=connection.id,
        **options,
    ).grant


def _listing(client):
    response = client.get(LISTING)
    assert response.status_code == 200, response.content
    return response.json()


def _listed(listing, name):
    [entry] = listing["apps"]
    return next(item for item in entry["environments"] if item["name"] == name)


def _session(lab):
    client, _ = agent_client(lab)
    return for_workflow(client, lab.workflow)


def _ask_for_app(lab, environments, access="read"):
    return filed(
        ask(
            _session(lab),
            kind="setup",
            durationSeconds=3600,
            action={
                "type": "agent_connection.app_access",
                "version": 1,
                "appId": str(lab.app.id),
                "environments": environments,
                "access": access,
            },
        )
    )


# --- Access given: the server makes the copies -----------------------------------


@pytest.mark.django_db
def test_a_grant_gives_the_agent_the_servers_copy_of_each_environment_key(lab):
    grant = _grant(lab, app_connection(lab, [lab.dev, lab.staging]))

    assert grant.is_active
    assert _held(lab.agent) == ["Development", "Staging"]
    for environment in (lab.dev, lab.staging):
        copy = _servers_copy(lab, environment)
        assert str(copy.created_by_id) == str(lab.approver.id)


FORGED = {
    "another seed": lambda lab: {
        "wrapped_seed": encrypt_asymmetric(
            random_hex(32), ed25519_pk_to_kx(lab.agent.identity_key)
        )
    },
    "not sealed": lambda lab: {"wrapped_seed": "", "wrapped_salt": None},
    "another key": lambda lab: {"identity_key": "ab" * 32},
}


@pytest.mark.django_db
@pytest.mark.parametrize("forged", FORGED.values(), ids=FORGED)
def test_a_copy_the_browser_sends_is_ignored(lab, forged):
    keys = [{**environment_key(lab.dev, lab.agent), **forged(lab)}]

    _grant(lab, app_connection(lab, [lab.dev]), environment_keys=keys)

    _servers_copy(lab, lab.dev)


@pytest.mark.django_db
def test_approving_app_access_gives_the_agent_the_servers_copies(lab):
    agent_request = _ask_for_app(lab, ["Development", "Staging"])

    approve(lab, agent_request, lab.approver_info)

    agent_request.refresh_from_db()
    assert agent_request.status == AgentRequest.APPROVED
    assert _held(lab.agent) == ["Development", "Staging"]
    _servers_copy(lab, lab.staging)


@pytest.mark.django_db
def test_a_partial_approval_gives_copies_of_what_it_grants_only(lab):
    agent_request = _ask_for_app(
        lab, ["Development", "Staging", "Production"], access="read_write"
    )
    partial = member(lab, "partial", app=lab.app, environments=[lab.dev, lab.staging])

    approve(
        lab,
        agent_request,
        info(partial),
        action={
            "type": "agent_connection.app_access",
            "version": 1,
            "appId": str(lab.app.id),
            "environmentIds": [str(lab.dev.id), str(lab.staging.id)],
            "access": "read_write",
        },
    )

    agent_request.refresh_from_db()
    assert agent_request.status == AgentRequest.APPROVED
    assert _held(lab.agent) == ["Development", "Staging"]
    _servers_copy(lab, lab.dev)


@pytest.mark.django_db
def test_renewing_an_expired_grant_gives_the_copies_back(lab):
    connection = app_connection(lab, [lab.dev])
    grant = _grant(
        lab, connection, expires_at=(timezone.now() + timedelta(minutes=5)).isoformat()
    )
    AgentWorkflowGrant.objects.filter(id=grant.id).update(
        expires_at=timezone.now() - timedelta(minutes=1)
    )
    end_lapsed_access(AgentWorkflowGrant.objects.filter(id=grant.id))
    assert _held(lab.agent) == []
    agent_request = filed(
        ask(
            _session(lab),
            kind="access_change",
            durationSeconds=900,
            action={
                "type": "agent_grant.renew",
                "version": 1,
                "connectionId": str(connection.id),
            },
        )
    )

    approve(lab, agent_request, lab.approver_info)

    agent_request.refresh_from_db()
    assert agent_request.grant.is_active
    assert _held(lab.agent) == ["Development"]
    _servers_copy(lab, lab.dev)


@pytest.mark.django_db
def test_editing_a_connection_gives_copies_of_what_it_adds_and_removes_the_rest(lab):
    connection = app_connection(lab, [lab.dev])
    _grant(lab, connection)

    def save(environments):
        UpdateAgentAppConnectionMutation.mutate(
            None,
            lab.approver_info,
            connection_id=connection.id,
            environment_ids=[str(environment.id) for environment in environments],
        )

    save([lab.dev, lab.staging])
    assert _held(lab.agent) == ["Development", "Staging"]
    _servers_copy(lab, lab.staging)

    save([lab.staging])
    assert _held(lab.agent) == ["Staging"]


# --- The access listing ------------------------------------------------------------


@pytest.mark.django_db
def test_the_listing_carries_the_servers_copies(lab):
    _grant(lab, app_connection(lab, [lab.dev, lab.staging]))

    listing = _listing(token_client(lab))

    [entry] = listing["apps"]
    assert entry["encryption"] == "SSE"
    for environment in (lab.dev, lab.staging):
        listed = _listed(listing, environment.name)
        assert KEY_FIELDS <= set(listed)
        assert listed["identityKey"] == environment.identity_key
        assert _open(lab, listed["wrappedSeed"]) == environment.seed
        assert _open(lab, listed["wrappedSalt"]) == environment.salt


@pytest.mark.django_db
def test_a_workflow_that_cannot_read_is_not_sent_the_seed(lab):
    _grant(lab, app_connection(lab, [lab.dev], policy=READS_ASK))

    listed = _listed(_listing(token_client(lab)), "Development")

    assert {"identityKey", "wrappedSalt"} <= set(listed)
    assert "wrappedSeed" not in listed


@pytest.mark.django_db
def test_a_grant_made_before_the_server_made_copies_gets_them_when_listed(lab):
    grant_app(lab, app_connection(lab, [lab.dev, lab.staging]))
    assert _held(lab.agent) == []

    listing = _listing(token_client(lab))

    assert _held(lab.agent) == ["Development", "Staging"]
    copy = _servers_copy(lab, lab.dev)
    assert copy.created_by_id is None
    assert _open(lab, _listed(listing, "Staging")["wrappedSeed"]) == lab.staging.seed
    # Listed again, nothing changes.
    _listing(token_client(lab))
    assert AgentEnvironmentKey.objects.get(id=copy.id).wrapped_seed == copy.wrapped_seed


@pytest.mark.django_db
def test_an_ended_grant_gets_no_copy_when_listed(lab):
    grant_app(
        lab,
        app_connection(lab, [lab.dev]),
        expires_at=timezone.now() - timedelta(minutes=1),
    )

    listing = _listing(token_client(lab))

    assert listing["apps"] == []
    assert _held(lab.agent) == []


@pytest.mark.django_db
def test_an_environment_without_a_server_key_is_listed_without_a_copy(lab):
    grant_app(lab, app_connection(lab, [lab.dev, lab.staging]))
    ServerEnvironmentKey.objects.filter(environment=lab.staging).delete()
    client = token_client(lab)

    listing = _listing(client)

    assert KEY_FIELDS <= set(_listed(listing, "Development"))
    assert not KEY_FIELDS & set(_listed(listing, "Staging"))
    assert _held(lab.agent) == ["Development"]
    body = refusal(client.get(_url(lab.app, "Staging")), 409, KEY_MISSING)
    assert body["error"] == "The secrets of orders-service (Staging) have no server-side key."


@pytest.mark.django_db
def test_an_environment_whose_copy_cannot_be_made_leaves_the_others_their_copies(lab):
    grant_app(lab, app_connection(lab, [lab.dev, lab.staging]))
    server_key = ServerEnvironmentKey.objects.get(environment=lab.staging)
    ServerEnvironmentKey.objects.create(
        environment=lab.staging,
        identity_key=server_key.identity_key,
        wrapped_seed=server_key.wrapped_seed,
        wrapped_salt=server_key.wrapped_salt,
    )

    listing = _listing(token_client(lab))

    assert KEY_FIELDS <= set(_listed(listing, "Development"))
    assert _held(lab.agent) == ["Development"]


# --- The end-to-end secrets API ----------------------------------------------------


@pytest.mark.django_db
def test_an_agent_reads_and_writes_ciphertext_the_server_can_open(lab):
    put_secret(lab.dev, "EXISTING", "first-value")
    _grant(lab, app_connection(lab, [lab.dev], policy=ALLOW_ALL))
    client = token_client(lab)

    read = client.get(_url(lab.app, "Development"))
    written = client.post(
        _url(lab.app, "Development"),
        {"secrets": [sealed_secret(lab.dev, "WRITTEN", "second-value")]},
        format="json",
    )

    assert read.status_code == 200, read.content
    [item] = read.json()
    assert (
        decrypt_asymmetric(item["value"], lab.dev.private_key, lab.dev.identity_key)
        == "first-value"
    )
    assert written.status_code == 200, written.content
    # The plaintext API, and so every server-side reader, opens what it wrote.
    plain = client.get(_plain_url(lab.app, "Development"))
    assert plain.status_code == 200, plain.content
    assert {secret["key"]: secret["value"] for secret in plain.json()} == {
        "EXISTING": "first-value",
        "WRITTEN": "second-value",
    }


@pytest.mark.django_db
def test_a_grant_made_before_the_server_made_copies_gets_one_when_used(lab):
    grant_app(lab, app_connection(lab, [lab.dev]))

    response = token_client(lab).get(_url(lab.app, "Development"))

    assert response.status_code == 200, response.content
    assert _held(lab.agent) == ["Development"]
    _servers_copy(lab, lab.dev)


@pytest.mark.django_db
def test_no_copy_is_made_for_a_call_the_grant_refuses(lab):
    grant_app(lab, app_connection(lab, [lab.dev], policy=READS_ASK))

    refusal(token_client(lab).get(_url(lab.app, "Development")), 403, "agent_access_ask")

    assert _held(lab.agent) == []


# --- Writes are checked as on the plaintext API -----------------------------------


@pytest.fixture
def writer(lab):
    """The Workflow may read and write Development; Production is out of its reach."""

    put_secret(lab.prod, "SHARED", "prod-value")
    grant_app(lab, app_connection(lab, [lab.dev], policy=ALLOW_ALL))
    lab.client = token_client(lab)
    return lab


def _references(count):
    return " ".join(f"${{KEY_{index}}}" for index in range(count))


def _both_apis(lab, method, entry, plain_entry):
    """The same write to the end-to-end API and to the plaintext one."""

    sealed = getattr(lab.client, method)(
        _url(lab.app, "Development"), {"secrets": [entry]}, format="json"
    )
    plain = getattr(lab.client, method)(
        _plain_url(lab.app, "Development"), {"secrets": [plain_entry]}, format="json"
    )
    return sealed, plain


def _events(lab, reason):
    return [
        event
        for event in AgentEvent.objects.filter(workflow=lab.workflow)
        if event.reason == reason
    ]


@pytest.mark.django_db
@pytest.mark.parametrize(
    "value, status, code",
    [
        (_references(101), 400, "agent_too_many_references"),
        ("${Production.SHARED}", 403, "agent_reference_not_readable"),
        ("prefix-${HOP}", 403, "agent_reference_not_readable"),
    ],
    ids=["too many references", "unreadable environment", "through another secret"],
)
def test_a_value_is_refused_with_the_plaintext_apis_code_and_message(
    writer, value, status, code
):
    put_secret(writer.dev, "HOP", "${Production.SHARED}")
    count = Secret.objects.filter(environment=writer.dev).count()

    sealed, plain = _both_apis(
        writer,
        "post",
        sealed_secret(writer.dev, "NEW", value),
        {"key": "NEW", "value": value},
    )

    assert refusal(sealed, status, code) == refusal(plain, status, code)
    assert Secret.objects.filter(environment=writer.dev).count() == count
    assert len(_events(writer, code)) == 2


@pytest.mark.django_db
def test_an_update_is_checked_too(writer):
    existing = put_secret(writer.dev, "EXISTING", "before")

    response = writer.client.put(
        _url(writer.app, "Development"),
        {
            "secrets": [
                {
                    "id": str(existing.id),
                    "value": encrypt_asymmetric(
                        "${Production.SHARED}", writer.dev.identity_key
                    ),
                }
            ]
        },
        format="json",
    )

    refusal(response, 403, "agent_reference_not_readable")
    existing.refresh_from_db()
    assert existing.version == 1


def _rename(environment, key):
    return {
        "key": encrypt_asymmetric(key, environment.identity_key),
        "keyDigest": blake2b_digest(key, environment.salt),
    }


MOVES = {
    "to another path": lambda lab: ({"path": "/moved"}, {"path": "/moved"}),
    "to another name": lambda lab: (_rename(lab.dev, "RENAMED"), {"key": "RENAMED"}),
}


@pytest.mark.django_db
@pytest.mark.parametrize("move", MOVES.values(), ids=MOVES)
def test_moving_a_value_that_refers_out_of_reach_is_refused(writer, move):
    stored = put_secret(writer.dev, "HOP", "${Production.SHARED}")
    sealed_change, plain_change = move(writer)

    sealed, plain = _both_apis(
        writer,
        "put",
        {"id": str(stored.id), **sealed_change},
        {"id": str(stored.id), **plain_change},
    )

    assert refusal(sealed, 403, "agent_reference_not_readable") == refusal(
        plain, 403, "agent_reference_not_readable"
    )
    stored.refresh_from_db()
    assert (stored.path, stored.version) == ("/", 1)


@pytest.mark.django_db
def test_a_value_within_reach_is_written(writer):
    put_secret(writer.dev, "LOCAL", "local-value")

    response = writer.client.post(
        _url(writer.app, "Development"),
        {"secrets": [sealed_secret(writer.dev, "NEW", _references(99) + " ${LOCAL}")]},
        format="json",
    )

    assert response.status_code == 200, response.content


@pytest.mark.django_db
@pytest.mark.parametrize(
    "field, sealed",
    [("key", True), ("value", True), ("comment", True), ("key", False), ("value", False)],
    ids=["key", "value", "comment", "empty key", "empty value"],
)
def test_a_key_value_or_comment_the_server_cannot_open_is_refused(writer, field, sealed):
    entry = sealed_secret(writer.dev, "NEW", "value")
    entry[field] = (
        encrypt_asymmetric("${Production.SHARED}", random_hex(32)) if sealed else ""
    )

    body = refusal(
        writer.client.post(
            _url(writer.app, "Development"), {"secrets": [entry]}, format="json"
        ),
        400,
        "invalid_ciphertext",
    )

    assert body["error"] == (
        "A key, value or comment is not encrypted to the key of orders-service (Development)."
    )
    assert not Secret.objects.filter(environment=writer.dev).exists()


def _wrong_digest(lab):
    put_secret(lab.dev, "DATABASE_URL", "postgres://real")
    return {**sealed_secret(lab.dev, "DATABASE_URL", "postgres://agent"), "keyDigest": "00" * 32}


def _empty_key(lab):
    return {
        **sealed_secret(lab.dev, "NEW", "value"),
        "key": encrypt_asymmetric("", lab.dev.identity_key),
        "keyDigest": blake2b_digest("", lab.dev.salt),
    }


@pytest.mark.django_db
@pytest.mark.parametrize(
    "entry", [_wrong_digest, _empty_key], ids=["an existing name", "an empty key"]
)
def test_a_key_sent_without_its_own_digest_is_refused(writer, entry):
    """The view finds duplicates by the digest it is sent, so a made-up one
    would add a second secret of a name, which a create may not overwrite."""

    entry = entry(writer)
    count = Secret.objects.filter(environment=writer.dev).count()

    refusal(
        writer.client.post(
            _url(writer.app, "Development"), {"secrets": [entry]}, format="json"
        ),
        400,
        "invalid_key_digest",
    )

    assert Secret.objects.filter(environment=writer.dev).count() == count
    assert len(_events(writer, "invalid_key_digest")) == 1


@pytest.mark.django_db
def test_the_true_digest_of_an_existing_name_is_found_as_a_duplicate(writer):
    put_secret(writer.dev, "DATABASE_URL", "postgres://real")

    response = writer.client.post(
        _url(writer.app, "Development"),
        {"secrets": [sealed_secret(writer.dev, "DATABASE_URL", "postgres://agent")]},
        format="json",
    )

    assert response.status_code == 409, response.content
    assert Secret.objects.filter(environment=writer.dev).count() == 1


@pytest.mark.django_db
def test_an_update_that_keeps_the_key_with_another_digest_is_refused(writer):
    stored = put_secret(writer.dev, "EXISTING", "before")

    refusal(
        writer.client.put(
            _url(writer.app, "Development"),
            {
                "secrets": [
                    {
                        "id": str(stored.id),
                        "key": encrypt_asymmetric("EXISTING", writer.dev.identity_key),
                        "keyDigest": "00" * 32,
                    }
                ]
            },
            format="json",
        ),
        400,
        "invalid_key_digest",
    )

    stored.refresh_from_db()
    assert (stored.key_digest, stored.version) == (
        blake2b_digest("EXISTING", writer.dev.salt),
        1,
    )


@pytest.mark.django_db
def test_a_create_with_one_bad_entry_writes_nothing(writer):
    bad = {**sealed_secret(writer.dev, "SECOND", "two"), "tags": ["t" * 200]}

    response = writer.client.post(
        _url(writer.app, "Development"),
        {"secrets": [sealed_secret(writer.dev, "FIRST", "one"), bad]},
        format="json",
    )

    assert response.status_code == 400, response.content
    assert response.json()["error"].startswith("Tag name exceeds")
    assert not Secret.objects.filter(environment=writer.dev).exists()
    assert not SecretEvent.objects.filter(environment=writer.dev).exists()


@pytest.mark.django_db
def test_an_update_with_one_bad_entry_writes_nothing(writer):
    first = put_secret(writer.dev, "FIRST", "one")
    second = put_secret(writer.dev, "SECOND", "two")

    response = writer.client.put(
        _url(writer.app, "Development"),
        {
            "secrets": [
                {
                    "id": str(first.id),
                    "value": encrypt_asymmetric("changed", writer.dev.identity_key),
                },
                {"id": str(second.id), "tags": ["x" * 65]},
            ]
        },
        format="json",
    )

    assert response.status_code == 400, response.content
    first.refresh_from_db()
    assert first.version == 1
    assert not SecretEvent.objects.filter(environment=writer.dev).exists()
