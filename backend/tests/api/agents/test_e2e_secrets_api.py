"""An Agent token on the end-to-end secrets API, and the keys its access
listing carries. The Console decides every call from the token's Workflow
grants, and serves ciphertext only an Agent with its own copy of the
environment's key can open."""

from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from django.utils import timezone
from rest_framework.test import APIClient

import api.views.agents.app_secrets as app_secrets
from api.models import (
    AgentEnvironmentKey,
    AgentEvent,
    AgentToken,
    AgentWorkflow,
    AgentWorkflowGrant,
    Organisation,
    PersonalSecret,
    Secret,
    SecretEvent,
    SecretReadEvent,
)
from api.utils.agent_access import iso_timestamp
from api.utils.agent_app_access import DEFAULT_POLICY
from api.utils.crypto import decrypt_asymmetric, env_keypair
from backend.graphene.agents.mutations import (
    AssignAgentMemberMutation,
    GrantAgentWorkflowMutation,
    RemoveAgentMemberMutation,
)
from tests.webauth_fixtures import DeviceKey, make_device

from .agent_keys import (
    add_member,
    agent_key_from_token,
    create_agent,
    e2e_app,
    environment_key,
    give_environment_key,
    sealed_secret,
    token_client,
    wrap_for_member,
)
from .app_secrets import app_connection, refusal, sse_app
from .custom_connections import (
    SERVER_KEYPAIR,
    fetch_config,
    info,
    member_client,
    use_test_server_keypair,
)


ALLOW_ALL = {"version": 1, "default": "allow", "rules": []}
LISTING = "/v1/agents/app-access/"
KEY_FIELDS = {"identityKey", "wrappedSalt", "wrappedSeed"}
KEY_MISSING = "agent_environment_key_missing"


def _policy(**effects):
    """Everything allowed except the classes given another effect."""

    return {
        "version": 1,
        "default": "allow",
        "rules": [{"class": name, "effect": effect} for name, effect in effects.items()],
    }


@pytest.fixture
def lab(db, monkeypatch):
    """An Agent whose key the server does not hold, an end-to-end encrypted
    app whose keys the Owner holds, and a token the Owner made in a browser."""

    use_test_server_keypair(monkeypatch)
    monkeypatch.setattr("api.utils.secrets.get_server_keypair", lambda: SERVER_KEYPAIR)
    organisation = Organisation.objects.create(
        name="End-to-end secrets", identity_key="00" * 32, plan=Organisation.PRO_PLAN
    )
    space = SimpleNamespace(organisation=organisation)
    space.owner = space.member = add_member(organisation, "owner", managed_key="owner")
    space.info = info(space.owner)
    space.agent, space.workflow, space.keyring = create_agent(space.owner)
    space.second = AgentWorkflow.objects.create(
        organisation=organisation, agent=space.agent, name="Second"
    )
    space.app, space.envs = e2e_app(
        space, environments=("Development", "Staging", "Production")
    )
    space.dev, space.staging, space.prod = space.envs
    for environment in space.envs:
        give_environment_key(space.owner, environment)
    space.client = token_client(space.keyring, space.workflow, space.owner)
    return space


def _give(lab, environments, *, policy=ALLOW_ALL, workflow=None, **options):
    """Grant a Workflow a Connection to these environments, with the copies
    of their keys the Owner's browser makes for the Agent."""

    connection = app_connection(lab, environments, app=lab.app, policy=policy)
    grant = GrantAgentWorkflowMutation.mutate(
        None,
        lab.info,
        workflow_id=(workflow or lab.workflow).id,
        connection_id=connection.id,
        environment_keys=[
            environment_key(environment, lab.agent) for environment in environments
        ],
        **options,
    ).grant
    return connection, grant


def _url(app, environment_name, **query):
    params = {"app_id": str(app.id), "env": environment_name, **query}
    return "/secrets/?" + "&".join(f"{key}={value}" for key, value in params.items())


def _store(environment, key, value, comment=""):
    """A secret already in the environment, sealed by whoever wrote it."""

    sealed = sealed_secret(environment, key, value, comment)
    return Secret.objects.create(
        environment=environment,
        path="/",
        key=sealed["key"],
        key_digest=sealed["keyDigest"],
        value=sealed["value"],
        comment=sealed["comment"],
        version=1,
    )


def _listing(client):
    response = client.get(LISTING)
    assert response.status_code == 200, response.content
    return response.json()


def _environment(listing, name, entry=0):
    return next(
        item for item in listing["apps"][entry]["environments"] if item["name"] == name
    )


def _agent_key(lab, listing, client=None):
    return agent_key_from_token(
        (client or lab.client).full_token, listing["agentKey"]["wrappedKeyShare"]
    )


def _open(lab, listing, wrapped, client=None):
    public_key, private_key = _agent_key(lab, listing, client)
    return decrypt_asymmetric(wrapped, private_key, public_key)


def _events(lab):
    return list(AgentEvent.objects.filter(workflow=lab.workflow).order_by("ingest_seq"))


# --- The access listing (4.1) --------------------------------------------------


def test_the_listing_carries_what_the_cli_needs_to_read_an_end_to_end_app(lab):
    connection, grant = _give(lab, [lab.dev, lab.staging], policy=DEFAULT_POLICY)

    listing = _listing(lab.client)

    assert listing["schemaVersion"] == 1
    assert listing["expired"] == []
    assert listing["agentKey"] == {
        "wrappedKeyShare": lab.client.agent_token.wrapped_key_share
    }
    [entry] = listing["apps"]
    assert set(entry) == {
        "connectionId",
        "connectionName",
        "grantId",
        "app",
        "environments",
        "access",
        "grantExpiresAt",
        "encryption",
    }
    assert entry["encryption"] == "E2E"
    assert entry["app"] == {"id": str(lab.app.id), "name": "ledger"}
    assert entry["grantId"] == str(grant.id)
    for environment in (lab.dev, lab.staging):
        listed = _environment(listing, environment.name)
        assert set(listed) == {"id", "name", "envType"} | KEY_FIELDS
        assert listed["identityKey"] == environment.identity_key
        # The token and the server's share rebuild the Agent's key, which
        # opens the environment's seed and salt.
        seed = _open(lab, listing, listed["wrappedSeed"])
        assert seed == environment.seed
        assert _open(lab, listing, listed["wrappedSalt"]) == environment.salt
        assert env_keypair(seed) == (environment.identity_key, environment.private_key)


def test_the_agents_key_is_the_one_its_members_hold(lab):
    _give(lab, [lab.dev])

    assert _agent_key(lab, _listing(lab.client)) == (
        lab.keyring.kx_public_key,
        lab.keyring.kx_private_key,
    )


def test_an_app_with_server_side_encryption_is_listed_with_the_servers_copies(lab):
    app, [environment] = sse_app(lab, name="orders", environments=["Development"])
    connection = app_connection(lab, [environment], app=app, policy=ALLOW_ALL)
    AgentWorkflowGrant.objects.create(
        organisation=lab.organisation, workflow=lab.workflow, connection=connection
    )

    listing = _listing(lab.client)

    [entry] = listing["apps"]
    assert entry["encryption"] == "SSE"
    [listed] = entry["environments"]
    assert set(listed) == {"id", "name", "envType"} | KEY_FIELDS
    assert listed["identityKey"] == environment.identity_key
    # The token opens the server's copy as it opens one a member made.
    assert _open(lab, listing, listed["wrappedSeed"]) == environment.seed
    assert _open(lab, listing, listed["wrappedSalt"]) == environment.salt


def test_the_server_makes_no_copy_for_an_end_to_end_encrypted_app(lab):
    connection = app_connection(lab, [lab.dev], app=lab.app, policy=ALLOW_ALL)
    AgentWorkflowGrant.objects.create(
        organisation=lab.organisation, workflow=lab.workflow, connection=connection
    )

    listing = _listing(lab.client)
    refusal(lab.client.get(_url(lab.app, "Development")), 409, KEY_MISSING)

    assert listing["apps"][0]["encryption"] == "E2E"
    assert not KEY_FIELDS & set(_environment(listing, "Development"))
    assert not AgentEnvironmentKey.objects.exists()


def test_an_environment_the_agent_holds_no_copy_of_carries_no_key(lab):
    _give(lab, [lab.dev, lab.staging])
    AgentEnvironmentKey.objects.filter(environment=lab.staging).delete()

    listing = _listing(lab.client)

    assert KEY_FIELDS <= set(_environment(listing, "Development"))
    assert not KEY_FIELDS & set(_environment(listing, "Staging"))


def test_the_listing_never_carries_another_agents_copy(lab):
    connection, _ = _give(lab, [lab.dev, lab.staging])
    other_agent, other_workflow, _ = create_agent(lab.owner, name="Other")
    GrantAgentWorkflowMutation.mutate(
        None,
        lab.info,
        workflow_id=other_workflow.id,
        connection_id=connection.id,
        environment_keys=[
            environment_key(environment, other_agent)
            for environment in (lab.dev, lab.staging)
        ],
    )
    AgentEnvironmentKey.objects.filter(agent=lab.agent, environment=lab.staging).delete()

    listing = _listing(lab.client)

    # Its own copy of Development, which its key opens; of Staging it holds
    # none, though the other Agent does.
    listed = _environment(listing, "Development")
    assert _open(lab, listing, listed["wrappedSeed"]) == lab.dev.seed
    assert not KEY_FIELDS & set(_environment(listing, "Staging"))


@pytest.mark.parametrize("effect", ["ask", "block"])
def test_a_workflow_that_cannot_read_is_not_sent_the_seed(lab, effect):
    _give(lab, [lab.dev], policy=_policy(read=effect))

    listed = _environment(_listing(lab.client), "Development")

    assert "wrappedSeed" not in listed
    # The public key and the salt are what a write needs.
    assert listed["identityKey"] == lab.dev.identity_key
    assert _open(lab, _listing(lab.client), listed["wrappedSalt"]) == lab.dev.salt


def test_a_temporary_allow_to_read_brings_the_seed(lab):
    _, grant = _give(lab, [lab.dev], policy=_policy(read="ask"))
    grant.temporary_allows = [
        {
            "id": str(uuid4()),
            "class": "read",
            "expiresAt": iso_timestamp(timezone.now() + timedelta(minutes=10)),
            "requestId": "r",
        }
    ]
    grant.save()

    assert "wrappedSeed" in _environment(_listing(lab.client), "Development")


def test_the_seed_follows_what_the_workflow_can_read_through_any_connection(lab):
    _give(lab, [lab.dev, lab.staging], policy=_policy(read="block"))
    _give(lab, [lab.dev])

    listing = _listing(lab.client)

    # Development is readable through the second Connection, Staging through none.
    assert "wrappedSeed" in _environment(listing, "Development", entry=0)
    assert "wrappedSeed" in _environment(listing, "Development", entry=1)
    assert "wrappedSeed" not in _environment(listing, "Staging", entry=0)


def test_a_workflow_without_a_grant_is_listed_no_app_and_no_environment_key(lab):
    _give(lab, [lab.dev])
    other = token_client(lab.keyring, lab.second, lab.owner)

    listing = _listing(other)

    assert listing["apps"] == []
    assert "ph:v1:" not in str(listing)


def test_an_expired_grant_lists_no_key(lab):
    _, grant = _give(lab, [lab.dev])
    AgentWorkflowGrant.objects.filter(id=grant.id).update(
        expires_at=timezone.now() - timedelta(minutes=1)
    )

    listing = _listing(lab.client)

    assert listing["apps"] == []
    assert [item["app"]["id"] for item in listing["expired"]] == [str(lab.app.id)]
    assert "ph:v1:" not in str(listing)


def test_the_runtime_config_lists_the_app_without_keys(lab):
    _give(lab, [lab.dev])

    config = fetch_config(lab.client, lab.workflow)

    [entry] = config["appConnections"]
    assert entry["app"] == {"id": str(lab.app.id), "name": "ledger"}
    assert entry["environments"] == [
        {"id": str(lab.dev.id), "name": "Development", "envType": "custom"}
    ]
    assert "encryption" not in entry
    assert "ph:v1:" not in str(config["appConnections"])


def test_a_member_is_still_refused_the_listing(lab):
    refusal(member_client(lab).get(LISTING), 403, "agent_token_required")


# --- Reading and writing ciphertext (4.2) ----------------------------------------


def _decrypt(environment, value):
    return decrypt_asymmetric(value, environment.private_key, environment.identity_key)


def test_an_agent_reads_ciphertext_and_opens_it_with_its_own_key(lab):
    _give(lab, [lab.dev], policy=DEFAULT_POLICY)
    secret = _store(lab.dev, "DATABASE_URL", "postgres://dev", comment="primary")
    _store(lab.staging, "DATABASE_URL", "postgres://staging")

    response = lab.client.get(_url(lab.app, "development"))

    assert response.status_code == 200, response.content
    [item] = response.json()
    # As a service account is served it: the row as stored.
    assert item["id"] == str(secret.id)
    assert (item["key"], item["value"], item["comment"]) == (
        secret.key,
        secret.value,
        secret.comment,
    )
    assert item["key_digest"] == secret.key_digest
    assert item["path"] == "/"
    assert item["override"] is None
    # The CLI's side: the seed from the listing gives the environment's key.
    listing = _listing(lab.client)
    seed = _open(lab, listing, _environment(listing, "Development")["wrappedSeed"])
    public_key, private_key = env_keypair(seed)
    assert decrypt_asymmetric(item["value"], private_key, public_key) == "postgres://dev"
    assert decrypt_asymmetric(item["key"], private_key, public_key) == "DATABASE_URL"
    assert decrypt_asymmetric(item["comment"], private_key, public_key) == "primary"


def test_the_camel_case_header_is_honoured_as_for_other_tokens(lab):
    _give(lab, [lab.dev])
    secret = _store(lab.dev, "API_KEY", "value")

    [item] = lab.client.get(
        _url(lab.app, "Development"), HTTP_X_USE_CAMEL_CASE="true"
    ).json()

    assert item["keyDigest"] == secret.key_digest


def test_a_read_can_be_narrowed_by_key_digest_and_path(lab):
    _give(lab, [lab.dev])
    wanted = _store(lab.dev, "API_KEY", "one")
    _store(lab.dev, "OTHER", "two")
    nested = _store(lab.dev, "NESTED", "three")
    Secret.objects.filter(id=nested.id).update(path="/backend")

    by_digest = lab.client.get(
        _url(lab.app, "Development"), HTTP_KEYDIGEST=wanted.key_digest
    ).json()
    by_path = lab.client.get(_url(lab.app, "Development"), HTTP_PATH="/backend").json()

    assert [item["id"] for item in by_digest] == [str(wanted.id)]
    assert [item["id"] for item in by_path] == [str(nested.id)]


def test_a_members_personal_override_is_never_served_to_an_agent(lab):
    _give(lab, [lab.dev])
    secret = _store(lab.dev, "API_KEY", "shared")
    PersonalSecret.objects.create(
        secret=secret, user=lab.owner, value="ph:v1:" + "ab" * 32 + ":mine"
    )

    [item] = lab.client.get(_url(lab.app, "Development")).json()

    assert item["override"] is None
    assert ":mine" not in str(item)


def test_an_agent_creates_updates_and_deletes_with_ciphertext_it_sealed(lab):
    _give(lab, [lab.dev])
    url = _url(lab.app, "Development")

    created = lab.client.post(
        url,
        {"secrets": [sealed_secret(lab.dev, "API_KEY", "first", comment="note")]},
        format="json",
    )

    assert created.status_code == 200, created.content
    assert created.content == b""
    secret = Secret.objects.get(environment=lab.dev)
    assert _decrypt(lab.dev, secret.key) == "API_KEY"
    assert _decrypt(lab.dev, secret.value) == "first"
    assert secret.version == 1

    updated = lab.client.put(
        url,
        {
            "secrets": [
                {"id": str(secret.id), **sealed_secret(lab.dev, "API_KEY", "second")}
            ]
        },
        format="json",
    )

    assert updated.status_code == 200, updated.content
    assert updated.content == b""
    secret.refresh_from_db()
    assert _decrypt(lab.dev, secret.value) == "second"
    assert secret.version == 2

    deleted = lab.client.delete(url, {"secrets": [str(secret.id)]}, format="json")

    assert deleted.status_code == 200, deleted.content
    secret.refresh_from_db()
    assert secret.deleted_at is not None
    assert lab.client.get(url).json() == []
    # Nothing the grant allowed leaves an Agent event.
    assert _events(lab) == []


def test_every_secret_read_or_written_is_logged_with_the_agent_its_token_and_workflow(lab):
    _give(lab, [lab.dev])
    url = _url(lab.app, "Development")
    first = _store(lab.dev, "FIRST", "one")
    second = _store(lab.dev, "SECOND", "two")

    lab.client.get(url, HTTP_USER_AGENT="phase-cli/2")
    lab.client.post(
        url, {"secrets": [sealed_secret(lab.dev, "THIRD", "three")]}, format="json"
    )
    lab.client.put(
        url,
        {"secrets": [{"id": str(first.id), **sealed_secret(lab.dev, "FIRST", "uno")}]},
        format="json",
    )
    lab.client.delete(url, {"secrets": [str(second.id)]}, format="json")

    events = SecretEvent.objects.filter(environment=lab.dev)
    assert sorted(events.values_list("event_type", flat=True)) == ["C", "D", "R", "R", "U"]
    for event in events:
        assert str(event.agent_id) == str(lab.agent.id)
        assert str(event.agent_token_id) == str(lab.client.agent_token.id)
        assert str(event.agent_workflow_id) == str(lab.workflow.id)
        assert event.user_id is None and event.service_account_id is None
    reads = events.filter(event_type=SecretEvent.READ)
    assert {str(event.secret_id) for event in reads} == {str(first.id), str(second.id)}
    assert {event.user_agent for event in reads} == {"phase-cli/2"}
    # A read keeps no copy of what was read.
    assert {event.value for event in reads} == {""}
    # An Agent's read is not in the per-fetch read log.
    assert not SecretReadEvent.objects.filter(environment_id=lab.dev.id).exists()


def test_a_workflow_that_cannot_read_is_answered_with_the_ids_of_what_it_wrote(lab):
    _give(lab, [lab.dev], policy=_policy(read="block"))
    url = _url(lab.app, "Development")

    created = lab.client.post(
        url, {"secrets": [sealed_secret(lab.dev, "API_KEY", "v")]}, format="json"
    )

    secret = Secret.objects.get(environment=lab.dev)
    assert created.status_code == 200, created.content
    assert created.json() == [{"id": str(secret.id)}]
    updated = lab.client.put(
        url,
        {"secrets": [{"id": str(secret.id), **sealed_secret(lab.dev, "API_KEY", "w")}]},
        format="json",
    )
    assert updated.json() == [{"id": str(secret.id)}]
    # It still cannot read.
    refusal(lab.client.get(url), 403, "agent_access_blocked")


# --- Refusals ---------------------------------------------------------------------


def test_the_environment_is_named_by_app_and_environment_name_only(lab):
    _give(lab, [lab.dev])
    secret = _store(lab.dev, "API_KEY", "v")
    url = _url(lab.app, "Development")

    for response in (
        lab.client.get(url, HTTP_ENVIRONMENT=str(lab.dev.id)),
        lab.client.get("/secrets/", HTTP_ENVIRONMENT=str(lab.dev.id)),
        lab.client.get(_url(lab.app, "Development", secret_id=secret.id)),
        lab.client.get(url, HTTP_SECRET_ID=str(secret.id)),
        lab.client.get(f"/secrets/?app_id={lab.app.id}"),
        lab.client.get("/secrets/?env=Development"),
    ):
        refusal(response, 400, "environment_required")
    assert not SecretEvent.objects.exists()


def test_unknown_apps_and_environments_are_not_found(lab):
    elsewhere = SimpleNamespace(
        organisation=Organisation.objects.create(name="Elsewhere", identity_key="00" * 32)
    )
    theirs, _ = e2e_app(elsewhere, name="theirs", environments=["Development"])

    for url in (
        _url(lab.app, "nope"),
        _url(theirs, "Development"),
        f"/secrets/?app_id={uuid4()}&env=Development",
    ):
        refusal(lab.client.get(url), 404, "environment_not_found")


def test_no_grant_is_answered_with_the_request_to_send(lab):
    body = refusal(lab.client.get(_url(lab.app, "Staging")), 403, "agent_grant_missing")

    assert set(body) == {"error", "code", "request"}
    assert body["request"] == {
        "kind": "setup",
        "title": "Read secrets in ledger (Staging)",
        "action": {
            "type": "agent_connection.app_access",
            "version": 1,
            "appId": str(lab.app.id),
            "environments": ["Staging"],
            "access": "read",
        },
    }
    [event] = _events(lab)
    assert (event.reason, event.proxy_decision, event.status_code) == (
        "agent_grant_missing",
        AgentEvent.BLOCK,
        403,
    )
    assert event.path == "/secrets/"


def test_a_grant_of_another_workflow_does_not_count(lab):
    # The Agent holds the key through its second Workflow's grant.
    _give(lab, [lab.dev], workflow=lab.second)
    _store(lab.dev, "API_KEY", "v")

    refusal(lab.client.get(_url(lab.app, "Development")), 403, "agent_grant_missing")
    assert not SecretEvent.objects.exists()


def test_a_create_cannot_put_a_second_secret_under_a_key_that_is_taken(lab):
    # May read and create, not change what is there.
    _give(lab, [lab.dev], policy=_policy(update="block", delete="block"))
    url = _url(lab.app, "Development")
    existing = _store(lab.dev, "DATABASE_URL", "postgres://dev")
    again = sealed_secret(lab.dev, "DATABASE_URL", "postgres://elsewhere")

    # Naming the row that holds the key does not take it out of the check.
    for entry in (again, {**again, "id": str(existing.id)}):
        refused = lab.client.post(url, {"secrets": [entry]}, format="json")
        assert refused.status_code == 409, refused.content
    # Nor does sending the key twice in one call.
    twice = [sealed_secret(lab.dev, "API_KEY", "one"), sealed_secret(lab.dev, "API_KEY", "two")]
    assert lab.client.post(url, {"secrets": twice}, format="json").status_code == 409

    assert [str(row.id) for row in Secret.objects.filter(environment=lab.dev)] == [
        str(existing.id)
    ]
    # A new key is created under an id of the server's own.
    fresh = {**sealed_secret(lab.dev, "API_KEY", "one"), "id": str(existing.id)}
    assert lab.client.post(url, {"secrets": [fresh]}, format="json").status_code == 200
    assert Secret.objects.filter(environment=lab.dev).count() == 2


def test_an_expired_grant_is_answered_with_the_renewal_to_ask_for(lab):
    connection, grant = _give(lab, [lab.dev])
    AgentWorkflowGrant.objects.filter(id=grant.id).update(
        expires_at=timezone.now() - timedelta(minutes=1)
    )

    body = refusal(lab.client.get(_url(lab.app, "Development")), 403, "agent_grant_expired")

    assert body["request"]["action"] == {
        "type": "agent_grant.renew",
        "version": 1,
        "connectionId": str(connection.id),
    }


def test_a_class_that_asks_is_answered_with_the_allow_to_ask_for(lab):
    connection, _ = _give(lab, [lab.dev], policy=DEFAULT_POLICY)

    body = refusal(
        lab.client.post(
            _url(lab.app, "Development"),
            {"secrets": [sealed_secret(lab.dev, "API_KEY", "v")]},
            format="json",
        ),
        403,
        "agent_access_ask",
    )

    assert body["request"]["action"] == {
        "type": "agent_grant.allow",
        "version": 1,
        "connectionId": str(connection.id),
        "allow": {"classes": ["create"]},
    }
    assert not Secret.objects.exists()
    [event] = _events(lab)
    assert (event.reason, event.proxy_decision) == ("agent_access_ask", AgentEvent.ASK)


def test_a_blocked_class_names_the_connection_and_the_class(lab):
    connection, _ = _give(lab, [lab.dev], policy=_policy(delete="block"))
    secret = _store(lab.dev, "API_KEY", "v")

    body = refusal(
        lab.client.delete(
            _url(lab.app, "Development"), {"secrets": [str(secret.id)]}, format="json"
        ),
        403,
        "agent_access_blocked",
    )

    assert set(body) == {"error", "code", "connectionName", "class"}
    assert (body["connectionName"], body["class"]) == (connection.name, "delete")
    secret.refresh_from_db()
    assert secret.deleted_at is None


def test_an_app_without_server_side_encryption_is_not_refused_for_that(lab):
    _give(lab, [lab.dev])

    assert lab.client.get(_url(lab.app, "Development")).status_code == 200


def test_an_agent_without_its_own_copy_of_the_key_is_served_nothing(lab):
    _give(lab, [lab.dev])
    _store(lab.dev, "API_KEY", "v")
    AgentEnvironmentKey.objects.filter(agent=lab.agent, environment=lab.dev).delete()
    url = _url(lab.app, "Development")

    body = refusal(lab.client.get(url), 409, KEY_MISSING)
    refusal(
        lab.client.post(
            url, {"secrets": [sealed_secret(lab.dev, "NEW", "v")]}, format="json"
        ),
        409,
        KEY_MISSING,
    )

    assert set(body) == {"error", "code"}
    assert "ledger (Development)" in body["error"]
    assert Secret.objects.count() == 1
    assert not SecretEvent.objects.exists()
    events = _events(lab)
    assert [event.reason for event in events] == [KEY_MISSING, KEY_MISSING]
    assert {event.proxy_decision for event in events} == {AgentEvent.BLOCK}


def test_the_key_of_another_agent_does_not_count(lab):
    _give(lab, [lab.dev])
    other_agent, _, _ = create_agent(lab.owner, name="Other")
    AgentEnvironmentKey.objects.filter(agent=lab.agent).update(agent=other_agent)

    refusal(lab.client.get(_url(lab.app, "Development")), 409, KEY_MISSING)


def test_the_grant_is_decided_before_the_key_is_looked_for(lab):
    # No grant and no key: the Agent is told what to ask for.
    refusal(lab.client.get(_url(lab.app, "Development")), 403, "agent_grant_missing")


def test_an_app_with_server_side_encryption_is_served_here_too(lab):
    app, [environment] = sse_app(lab, name="orders", environments=["Development"])
    connection = app_connection(lab, [environment], app=app, policy=ALLOW_ALL)
    AgentWorkflowGrant.objects.create(
        organisation=lab.organisation, workflow=lab.workflow, connection=connection
    )
    url = _url(app, "Development")

    written = lab.client.post(
        url, {"secrets": [sealed_secret(environment, "API_KEY", "v")]}, format="json"
    )
    read = lab.client.get(url)

    assert written.status_code == 200, written.content
    assert read.status_code == 200, read.content
    [item] = read.json()
    assert decrypt_asymmetric(
        item["value"], environment.private_key, environment.identity_key
    ) == "v"
    # Its copy was made on first use, for a grant made without one.
    assert AgentEnvironmentKey.objects.filter(
        agent=lab.agent, environment=environment
    ).exists()


def test_a_personal_override_is_refused(lab):
    _give(lab, [lab.dev])
    entry = {
        **sealed_secret(lab.dev, "API_KEY", "v"),
        "override": {"value": "ph:v1:" + "ab" * 32 + ":mine", "isActive": True},
    }

    refusal(
        lab.client.post(_url(lab.app, "Development"), {"secrets": [entry]}, format="json"),
        400,
        "agent_override_unsupported",
    )
    assert not Secret.objects.exists()
    assert not PersonalSecret.objects.exists()


@pytest.mark.parametrize("stored_type", ["secret", "sealed"])
def test_an_agent_cannot_change_a_secret_into_a_config_value(lab, stored_type):
    _give(lab, [lab.dev])
    secret = _store(lab.dev, "API_KEY", "v")
    Secret.objects.filter(id=secret.id).update(type=stored_type)

    body = refusal(
        lab.client.put(
            _url(lab.app, "Development"),
            {"secrets": [{"id": str(secret.id), "type": "config"}]},
            format="json",
        ),
        403,
        "agent_type_change_refused",
    )

    assert set(body) == {"error", "code"}
    secret.refresh_from_db()
    assert (secret.type, secret.version) == (stored_type, 1)
    assert not SecretEvent.objects.exists()
    [event] = _events(lab)
    assert event.reason == "agent_type_change_refused"


@pytest.mark.parametrize(
    "secret_type",
    ["Config", " config ", "note", None],
    ids=["capitalised", "padded", "unknown", "null"],
)
def test_a_type_that_is_not_exactly_a_secret_type_is_refused(lab, secret_type):
    _give(lab, [lab.dev])
    url = _url(lab.app, "Development")
    secret = _store(lab.dev, "API_KEY", "v")

    created = lab.client.post(
        url,
        {"secrets": [{**sealed_secret(lab.dev, "OTHER", "v"), "type": secret_type}]},
        format="json",
    )
    updated = lab.client.put(
        url, {"secrets": [{"id": str(secret.id), "type": secret_type}]}, format="json"
    )

    for response in (created, updated):
        body = refusal(response, 400, "invalid_secret_type")
        assert body["error"] == (
            "A secret's type must be exactly one of: secret, sealed, config."
        )
    [stored] = Secret.objects.all()
    assert (stored.type, stored.version) == ("secret", 1)
    assert not SecretEvent.objects.exists()
    assert {event.reason for event in _events(lab)} == {"invalid_secret_type"}


@pytest.mark.parametrize("secret_type", ["secret", "sealed", "config"])
def test_each_secret_type_can_be_created(lab, secret_type):
    _give(lab, [lab.dev])

    response = lab.client.post(
        _url(lab.app, "Development"),
        {"secrets": [{**sealed_secret(lab.dev, "API_KEY", "v"), "type": secret_type}]},
        format="json",
    )

    assert response.status_code == 200, response.content
    assert Secret.objects.get().type == secret_type


def test_a_secret_a_member_makes_of_a_config_value_meanwhile_is_not_retyped(lab, monkeypatch):
    _give(lab, [lab.dev])
    secret = _store(lab.dev, "FLAG", "on")
    Secret.objects.filter(id=secret.id).update(type="config")
    real_check = app_secrets._makes_config_of_a_secret

    def checked(request, environment):
        refused = real_check(request, environment)
        # Committed between the check and the update's own read of the row.
        Secret.objects.filter(id=secret.id).update(
            type="secret", value=sealed_secret(lab.dev, "FLAG", "now-a-secret")["value"]
        )
        return refused

    monkeypatch.setattr(app_secrets, "_makes_config_of_a_secret", checked)

    refusal(
        lab.client.put(
            _url(lab.app, "Development"),
            {"secrets": [{"id": str(secret.id), "type": "config"}]},
            format="json",
        ),
        403,
        "agent_type_change_refused",
    )

    secret.refresh_from_db()
    assert secret.type == "secret"
    assert _decrypt(lab.dev, secret.value) == "now-a-secret"


def test_a_config_value_can_still_be_written_as_one(lab):
    _give(lab, [lab.dev])
    secret = _store(lab.dev, "FLAG", "on")
    Secret.objects.filter(id=secret.id).update(type="config")

    response = lab.client.put(
        _url(lab.app, "Development"),
        {
            "secrets": [
                {"id": str(secret.id), "type": "config", **sealed_secret(lab.dev, "FLAG", "off")}
            ]
        },
        format="json",
    )

    assert response.status_code == 200, response.content
    secret.refresh_from_db()
    assert (secret.type, _decrypt(lab.dev, secret.value)) == ("config", "off")


@pytest.mark.parametrize(
    "ask",
    [
        {"query": "dynamic=true"},
        {"query": "lease=true"},
        {"header": {"HTTP_DYNAMIC": "true"}},
        {"header": {"HTTP_INCLUDE_DYNAMIC": "true"}},
        {"header": {"HTTP_LEASE": "true"}},
        {"header": {"HTTP_LEASE_TTL": "60"}},
        {"header": {"HTTP_DYNAMIC": "false"}},
    ],
    ids=["query", "lease query", "header", "include header", "lease header", "ttl header", "false"],
)
def test_dynamic_secrets_are_refused_by_query_and_by_header(lab, ask):
    _give(lab, [lab.dev])
    url = _url(lab.app, "Development")
    if "query" in ask:
        url = f"{url}&{ask['query']}"

    refusal(lab.client.get(url, **ask.get("header", {})), 403, "agent_dynamic_unsupported")


def test_values_are_not_read_for_references_here(lab, monkeypatch):
    _give(lab, [lab.dev])

    def unreadable(*arguments):
        raise AssertionError("a sealed value was read")

    monkeypatch.setattr(app_secrets, "_refers_outside_readable", unreadable)
    monkeypatch.setattr(app_secrets, "_holds_too_many_references", unreadable)

    response = lab.client.post(
        _url(lab.app, "Development"),
        {"secrets": [sealed_secret(lab.dev, "API_KEY", "${staging.API_KEY}")]},
        format="json",
    )

    assert response.status_code == 200, response.content


# --- The token ---------------------------------------------------------------------


def test_an_unknown_or_revoked_token_is_invalid(lab):
    _give(lab, [lab.dev])
    unknown = APIClient()
    unknown.credentials(HTTP_AUTHORIZATION="Bearer Agent " + "ab" * 32)

    body = refusal(unknown.get(_url(lab.app, "Development")), 401, "invalid_token")

    assert set(body) == {"error", "code"}
    assert lab.client.get(_url(lab.app, "Development")).status_code == 200
    AgentToken.objects.get(id=lab.client.agent_token.id).delete()
    refusal(lab.client.get(_url(lab.app, "Development")), 401, "invalid_token")


def test_a_token_whose_creator_lost_the_workflow_is_invalid(lab):
    developer = add_member(lab.organisation, "developer")
    membership = AssignAgentMemberMutation.mutate(
        None,
        lab.info,
        agent_id=lab.agent.id,
        member_id=developer.id,
        workflow_ids=[lab.workflow.id],
        wrapped_keyring=wrap_for_member(lab.keyring, developer),
    ).membership
    _give(lab, [lab.dev])
    client = token_client(lab.keyring, lab.workflow, developer)
    assert client.get(_url(lab.app, "Development")).status_code == 200

    RemoveAgentMemberMutation.mutate(None, lab.info, membership_id=membership.id)

    refusal(client.get(_url(lab.app, "Development")), 401, "invalid_token")


def test_a_token_pinned_to_a_device_needs_that_devices_proof_here_too(lab):
    _give(lab, [lab.dev])
    key = DeviceKey()
    AgentToken.objects.filter(id=lab.client.agent_token.id).update(
        device=make_device(lab.organisation, key, lab.owner)
    )
    url = _url(lab.app, "Development")
    token = lab.client.full_token.split(":")[2]

    refused = lab.client.get(url)

    assert refused.status_code == 401, refused.content
    assert refused["WWW-Authenticate"] == 'DPoP error="invalid_dpop_proof"'
    assert refused.json()["code"] == "device_proof_rejected"
    proof = key.proof("GET", "https://console.example.com/secrets/", token)
    assert lab.client.get(url, HTTP_DPOP=proof).status_code == 200


def test_the_token_bootstrap_endpoint_still_refuses_an_agent_token(lab):
    response = lab.client.get("/secrets/tokens/")

    assert response.status_code == 401, response.content
