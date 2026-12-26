"""Edges of the end-to-end Agent key handling."""

import threading
from datetime import timedelta
from types import SimpleNamespace

import pytest
from django.utils import timezone
from graphql import GraphQLError

import backend.graphene.agents.mutations as agent_mutations
from api.models import (
    AgentEnvironmentKey,
    AgentHandler,
    AgentMembership,
    AgentWorkflow,
    AgentWorkflowGrant,
    AgentWorkflowMembership,
    Organisation,
)
from api.utils.agent_app_access import AppAccessError
from api.utils.crypto import decrypt_asymmetric, ed25519_pk_to_kx, encrypt_asymmetric, random_hex
from backend.graphene.agents.mutations import (
    EnableAgentServerSideKeyManagementMutation,
    GrantAgentWorkflowMutation,
    UpdateAgentHandlersMutation,
)

from .agent_keys import (
    add_member,
    create_agent,
    e2e_app,
    environment_key,
    give_environment_key,
    sealed_secret,
    token_client,
    wrap_for_server,
)
from .app_secrets import app_connection, sse_app
from .custom_connections import SERVER_KEYPAIR, info, use_test_server_keypair
from .test_token_retirement_concurrency import (  # noqa: F401
    _Side,
    _demote,
    _info,
    space,
)

ALLOW_ALL = {"version": 1, "default": "allow", "rules": []}


@pytest.fixture
def lab(db, monkeypatch):
    use_test_server_keypair(monkeypatch)
    monkeypatch.setattr("api.utils.secrets.get_server_keypair", lambda: SERVER_KEYPAIR)
    organisation = Organisation.objects.create(
        name="Hardening", identity_key="00" * 32, plan=Organisation.PRO_PLAN
    )
    lab = SimpleNamespace(organisation=organisation)
    lab.owner = lab.member = add_member(organisation, "owner", managed_key="owner")
    lab.info = info(lab.owner)
    lab.agent, lab.workflow, lab.keyring = create_agent(lab.owner)
    lab.second = AgentWorkflow.objects.create(
        organisation=organisation, agent=lab.agent, name="Second"
    )
    lab.app, (lab.dev, lab.staging) = e2e_app(lab)
    for environment in (lab.dev, lab.staging):
        give_environment_key(lab.owner, environment)
    return lab


def _grant(lab, connection, workflow=None, member=None, **options):
    return GrantAgentWorkflowMutation.mutate(
        None,
        info(member) if member else lab.info,
        workflow_id=(workflow or lab.workflow).id,
        connection_id=connection.id,
        **options,
    ).grant


def _connection(lab):
    return app_connection(lab, [lab.dev], app=lab.app, policy=ALLOW_ALL)


def _seed(lab):
    copy = AgentEnvironmentKey.objects.get(agent=lab.agent, environment=lab.dev)
    return decrypt_asymmetric(
        copy.wrapped_seed, lab.keyring.kx_private_key, lab.keyring.kx_public_key
    )


def test_a_copy_another_workflow_relies_on_is_not_replaced(lab):
    _grant(lab, _connection(lab), environment_keys=[environment_key(lab.dev, lab.agent)])
    member = add_member(lab.organisation, "second")
    membership = AgentMembership.objects.create(agent=lab.agent, member=member)
    AgentWorkflowMembership.objects.create(workflow=lab.second, agent_membership=membership)
    lab.app.members.add(member)
    give_environment_key(member, lab.dev)
    agent_key = ed25519_pk_to_kx(lab.agent.identity_key)

    _grant(
        lab,
        _connection(lab),
        workflow=lab.second,
        member=member,
        environment_keys=[
            {
                "environment_id": str(lab.dev.id),
                "identity_key": lab.dev.identity_key,
                "wrapped_seed": encrypt_asymmetric(random_hex(32), agent_key),
                "wrapped_salt": encrypt_asymmetric(random_hex(32), agent_key),
            }
        ],
    )

    assert _seed(lab) == lab.dev.seed


def test_an_environment_key_listed_twice_is_refused(lab):
    with pytest.raises((AppAccessError, GraphQLError), match="listed twice"):
        _grant(
            lab,
            _connection(lab),
            environment_keys=[environment_key(lab.dev, lab.agent) for _ in range(2)],
        )
    assert not AgentEnvironmentKey.objects.exists()


def test_the_server_is_not_given_the_key_of_an_agent_that_holds_environment_keys(lab):
    def enable():
        return EnableAgentServerSideKeyManagementMutation.mutate(
            None,
            lab.info,
            agent_id=lab.agent.id,
            server_wrapped_keyring=wrap_for_server(lab.keyring),
        )

    grant = _grant(
        lab, _connection(lab), environment_keys=[environment_key(lab.dev, lab.agent)]
    )
    with pytest.raises(GraphQLError, match="Revoke its access"):
        enable()
    lab.agent.refresh_from_db()
    assert not lab.agent.server_wrapped_keyring

    AgentWorkflowGrant.objects.filter(id=grant.id).update(
        expires_at=timezone.now() - timedelta(minutes=1)
    )
    enable()
    lab.agent.refresh_from_db()
    assert lab.agent.server_wrapped_keyring
    assert not AgentEnvironmentKey.objects.filter(agent=lab.agent).exists()


def test_copies_of_server_side_encrypted_environments_do_not_keep_the_server_from_the_key(lab):
    app, [environment] = sse_app(lab, name="orders", environments=["Development"])
    _grant(lab, app_connection(lab, [environment], app=app, policy=ALLOW_ALL))
    assert AgentEnvironmentKey.objects.filter(agent=lab.agent).exists()

    EnableAgentServerSideKeyManagementMutation.mutate(
        None,
        lab.info,
        agent_id=lab.agent.id,
        server_wrapped_keyring=wrap_for_server(lab.keyring),
    )

    lab.agent.refresh_from_db()
    assert lab.agent.server_wrapped_keyring


@pytest.mark.parametrize("method", ["post", "put", "delete"])
@pytest.mark.parametrize(
    "body",
    [{}, {"secrets": "x"}, {"secrets": [{}]}, {"secrets": [7]}, {"secrets": None}],
    ids=["no secrets", "not a list", "empty secret", "not an object", "null"],
)
def test_a_malformed_write_is_a_bad_request(lab, method, body):
    _grant(lab, _connection(lab), environment_keys=[environment_key(lab.dev, lab.agent)])
    client = token_client(lab.keyring, lab.workflow, lab.owner)
    client.raise_request_exception = False

    response = getattr(client, method)(
        f"/secrets/?app_id={lab.app.id}&env=Development", body, format="json"
    )

    assert 400 <= response.status_code < 500, response.content


def test_a_secret_without_its_digest_is_a_bad_request(lab):
    _grant(lab, _connection(lab), environment_keys=[environment_key(lab.dev, lab.agent)])
    client = token_client(lab.keyring, lab.workflow, lab.owner)
    client.raise_request_exception = False
    secret = sealed_secret(lab.dev, "A", "1")
    del secret["keyDigest"]

    response = client.post(
        f"/secrets/?app_id={lab.app.id}&env=Development", {"secrets": [secret]}, format="json"
    )

    assert response.status_code == 400, response.content


@pytest.mark.django_db(transaction=True)
def test_a_copy_given_while_its_member_is_demoted_does_not_stay(space, monkeypatch):
    agent = space.workflows[0].agent
    AgentHandler.objects.get_or_create(
        agent=agent,
        member=space.owner,
        defaults={"wrapped_keyring": "ph:v1:" + "ab" * 32 + ":copy"},
    )
    holding, release = threading.Event(), threading.Event()
    real_recipients = agent_mutations.agent_key_recipients

    def held_after_the_role_is_read(*arguments, **options):
        recipients = real_recipients(*arguments, **options)
        if threading.current_thread() is giving:
            holding.set()
            release.wait(15)
        return recipients

    monkeypatch.setattr(
        agent_mutations, "agent_key_recipients", held_after_the_role_is_read
    )
    giving = _Side(
        lambda: UpdateAgentHandlersMutation.mutate(
            None,
            _info(space.owner),
            organisation_id=space.organisation.id,
            handlers=[
                SimpleNamespace(
                    agent_id=agent.id,
                    member_id=member.id,
                    wrapped_keyring="ph:v1:" + "cd" * 32 + ":copy",
                )
                for member in (space.owner, space.admin, space.other_admin)
            ],
        )
    )
    demotion = _Side(_demote(space.owner, space.admin, space.developer_role))

    giving.start()
    assert holding.wait(15), giving.outcome
    demotion.start()
    demotion.join(2)
    waited = demotion.is_alive()
    release.set()
    giving.join(30)
    demotion.join(30)

    assert waited
    assert not AgentHandler.objects.filter(agent=agent, member=space.admin).exists()
