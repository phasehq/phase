"""An Agent reads an app without server-side encryption with its own copy of
each environment's key. The member who grants or approves the access makes
the copy in their browser; the server keeps it only while a grant covers the
environment."""

from datetime import timedelta
from types import SimpleNamespace

import pytest
from django.utils import timezone
from graphql import GraphQLError

from api.models import (
    AgentConnection,
    AgentEnvironmentKey,
    AgentMembership,
    AgentRequest,
    AgentWorkflow,
    AgentWorkflowGrant,
    AgentWorkflowMembership,
    EnvironmentKey,
    Organisation,
    ServerEnvironmentKey,
    ServiceAccount,
)
from api.utils.agent_access import end_lapsed_access
from api.utils.agent_app_access import connection_environments
from api.utils.crypto import decrypt_asymmetric
from backend.graphene.agents.mutations import (
    CreateAgentAppConnectionMutation,
    DeleteAgentConnectionMutation,
    DeleteAgentWorkflowMutation,
    GrantAgentWorkflowMutation,
    RevokeAgentWorkflowGrantMutation,
    UpdateAgentAppConnectionMutation,
)

from .agent_keys import (
    add_member,
    create_agent,
    e2e_app,
    environment_key,
    environment_key_variable,
    execute,
    give_environment_key,
    token_client,
)
from .app_secrets import app_connection, sse_app
from .custom_connections import (
    SERVER_KEYPAIR,
    approve,
    ask,
    custom_connection,
    filed,
    grant as grant_custom,
    info,
    use_test_server_keypair,
)


REQUIRED = "environment_keys_required"
NOT_HELD = "You can give an Agent the key of an environment only if you hold it yourself."


@pytest.fixture
def lab(db, monkeypatch):
    """An Owner who holds the keys of an end-to-end encrypted app with three
    environments, and two Agents whose keys the server does not hold."""

    use_test_server_keypair(monkeypatch)
    monkeypatch.setattr("api.utils.secrets.get_server_keypair", lambda: SERVER_KEYPAIR)
    organisation = Organisation.objects.create(
        name="Environment keys", identity_key="00" * 32, plan=Organisation.PRO_PLAN
    )
    space = SimpleNamespace(organisation=organisation)
    space.owner = space.member = add_member(organisation, "owner", managed_key="owner")
    space.info = info(space.owner)
    space.agent, space.workflow, space.keyring = create_agent(space.owner)
    space.second = AgentWorkflow.objects.create(
        organisation=organisation, agent=space.agent, name="Second"
    )
    space.other_agent, space.other_workflow, space.other_keyring = create_agent(
        space.owner, name="Other Agent"
    )
    space.app, space.envs = e2e_app(
        space, environments=("Development", "Staging", "Production")
    )
    space.dev, space.staging, space.prod = space.envs
    for environment in space.envs:
        give_environment_key(space.owner, environment)
    return space


def _connection(lab, environments, **options):
    return app_connection(lab, environments, app=lab.app, **options)


def _keys(lab, environments, agent=None):
    return [
        environment_key(environment, agent or lab.agent) for environment in environments
    ]


def _grant(lab, connection, workflow=None, member=None, **options):
    return GrantAgentWorkflowMutation.mutate(
        None,
        info(member) if member else lab.info,
        workflow_id=(workflow or lab.workflow).id,
        connection_id=connection.id,
        **options,
    ).grant


def _held(agent):
    """The environments an Agent holds a key copy of, by name."""

    return sorted(
        AgentEnvironmentKey.objects.filter(agent=agent).values_list(
            "environment__name", flat=True
        )
    )


def _code(raised):
    return (raised.value.extensions or {}).get("code")


def _opens(lab, copy, keyring=None):
    """A stored copy, opened with the Agent's key as the CLI would."""

    keyring = keyring or lab.keyring
    return tuple(
        decrypt_asymmetric(value, keyring.kx_private_key, keyring.kx_public_key)
        for value in (copy.wrapped_seed, copy.wrapped_salt)
    )


# --- Any app (R8) ----------------------------------------------------------------


def test_a_connection_can_be_made_for_an_app_without_server_side_encryption(lab):
    connection = CreateAgentAppConnectionMutation.mutate(
        None,
        lab.info,
        organisation_id=lab.organisation.id,
        name="Ledger",
        app_id=lab.app.id,
        environment_ids=[lab.dev.id, lab.staging.id],
    ).connection

    assert [environment.name for environment in connection_environments(connection)] == [
        "Development",
        "Staging",
    ]
    # Making it gives no Agent anything.
    assert not AgentEnvironmentKey.objects.exists()


def test_an_app_with_server_side_encryption_still_needs_a_server_key_for_each_environment(lab):
    app, [environment] = sse_app(lab, name="orders", environments=["Development"])
    ServerEnvironmentKey.objects.filter(environment=environment).delete()

    with pytest.raises(GraphQLError, match="has no server-side key") as raised:
        CreateAgentAppConnectionMutation.mutate(
            None,
            lab.info,
            organisation_id=lab.organisation.id,
            name="Orders",
            app_id=app.id,
            environment_ids=[environment.id],
        )
    assert _code(raised) == "sse_required"


def test_an_agent_can_ask_for_an_app_without_server_side_encryption(lab):
    client = token_client(lab.keyring, lab.workflow, lab.owner)

    agent_request = filed(
        ask(
            client,
            kind="setup",
            durationSeconds=3600,
            action={
                "type": "agent_connection.app_access",
                "version": 1,
                "appName": "ledger",
                "environments": ["Development"],
                "access": "read",
            },
        )
    )

    assert agent_request.action["appId"] == str(lab.app.id)
    assert agent_request.status == AgentRequest.PENDING


# --- Granting (R9) ---------------------------------------------------------------


def test_a_grant_without_the_agents_key_copies_is_refused(lab):
    connection = _connection(lab, [lab.dev, lab.staging])

    with pytest.raises(GraphQLError) as raised:
        _grant(lab, connection)

    assert _code(raised) == REQUIRED
    assert raised.value.message == (
        "An Agent that would use this has no copy of the key of 'Development', "
        "'Staging', which it needs because this app is end-to-end encrypted."
    )
    assert not AgentWorkflowGrant.objects.exists()
    assert not AgentEnvironmentKey.objects.exists()


def test_a_grant_with_a_copy_of_every_environment_key_stores_them_for_the_agent(lab):
    connection = _connection(lab, [lab.dev, lab.staging])
    keys = _keys(lab, [lab.dev, lab.staging])

    grant = _grant(lab, connection, environment_keys=keys)

    assert grant.is_active
    copies = {
        copy.environment.name: copy
        for copy in AgentEnvironmentKey.objects.select_related("environment")
    }
    assert set(copies) == {"Development", "Staging"}
    for environment, key in zip((lab.dev, lab.staging), keys):
        copy = copies[environment.name]
        assert str(copy.agent_id) == str(lab.agent.id)
        assert copy.identity_key == environment.identity_key
        assert (copy.wrapped_seed, copy.wrapped_salt) == (
            key["wrapped_seed"],
            key["wrapped_salt"],
        )
        assert str(copy.created_by_id) == str(lab.owner.id)
        assert _opens(lab, copy) == (environment.seed, environment.salt)
    # The other Agent was given nothing.
    assert _held(lab.other_agent) == []


def test_a_grant_missing_one_environments_key_stores_nothing(lab):
    connection = _connection(lab, [lab.dev, lab.staging])

    with pytest.raises(GraphQLError) as raised:
        _grant(lab, connection, environment_keys=_keys(lab, [lab.dev]))

    assert _code(raised) == REQUIRED
    assert "'Staging'" in raised.value.message
    assert "'Development'" not in raised.value.message
    assert not AgentWorkflowGrant.objects.exists()
    assert _held(lab.agent) == []


def test_the_argument_is_named_environment_keys_in_graphql(lab):
    connection = _connection(lab, [lab.dev])
    document = """
    mutation($workflow: ID!, $connection: ID!, $keys: [AgentEnvironmentKeyInput!]) {
      grantAgentWorkflow(
        workflowId: $workflow, connectionId: $connection, environmentKeys: $keys
      ) { grant { id } }
    }
    """

    without = execute(
        lab.owner, document, workflow=str(lab.workflow.id), connection=str(connection.id)
    )
    assert without.errors[0].extensions == {"code": REQUIRED}
    granted = execute(
        lab.owner,
        document,
        workflow=str(lab.workflow.id),
        connection=str(connection.id),
        keys=[environment_key_variable(lab.dev, lab.agent)],
    )

    assert granted.errors is None, granted.errors
    assert _held(lab.agent) == ["Development"]


def test_another_workflow_of_the_agent_needs_no_new_copy(lab):
    connection = _connection(lab, [lab.dev])
    _grant(lab, connection, environment_keys=_keys(lab, [lab.dev]))

    second = _grant(lab, connection, workflow=lab.second)

    assert second.is_active
    assert AgentEnvironmentKey.objects.count() == 1


def test_another_agent_needs_its_own_copy(lab):
    connection = _connection(lab, [lab.dev])
    _grant(lab, connection, environment_keys=_keys(lab, [lab.dev]))

    with pytest.raises(GraphQLError) as raised:
        _grant(lab, connection, workflow=lab.other_workflow)
    assert _code(raised) == REQUIRED

    _grant(
        lab,
        connection,
        workflow=lab.other_workflow,
        environment_keys=_keys(lab, [lab.dev], agent=lab.other_agent),
    )
    [copy] = AgentEnvironmentKey.objects.filter(agent=lab.other_agent)
    assert _opens(lab, copy, lab.other_keyring) == (lab.dev.seed, lab.dev.salt)


def test_the_agent_a_key_names_is_ignored_on_a_grant(lab):
    connection = _connection(lab, [lab.dev])
    key = {**environment_key(lab.dev, lab.agent), "agent_id": str(lab.other_agent.id)}

    _grant(lab, connection, environment_keys=[key])

    assert _held(lab.agent) == ["Development"]
    assert _held(lab.other_agent) == []


def test_a_copy_given_again_leaves_the_one_held(lab):
    connection = _connection(lab, [lab.dev])
    held = _keys(lab, [lab.dev])
    first = _grant(lab, connection, environment_keys=held)

    second = _grant(lab, connection, grant_id=first.id, environment_keys=_keys(lab, [lab.dev]))

    assert str(second.id) == str(first.id)
    [copy] = AgentEnvironmentKey.objects.all()
    assert copy.wrapped_seed == held[0]["wrapped_seed"]


def test_changing_a_grants_expiry_needs_no_new_copy(lab):
    connection = _connection(lab, [lab.dev])
    first = _grant(lab, connection, environment_keys=_keys(lab, [lab.dev]))

    changed = _grant(
        lab,
        connection,
        grant_id=first.id,
        expires_at=(timezone.now() + timedelta(hours=1)).isoformat(),
    )

    assert changed.expires_at is not None
    assert _held(lab.agent) == ["Development"]


@pytest.mark.parametrize(
    "change, message",
    [
        ({"identity_key": "ab" * 32}, "is not valid"),
        ({"wrapped_seed": ""}, "is not valid"),
        ({"wrapped_salt": "not sealed"}, "is not valid"),
        ({"wrapped_seed": "ph:v1:" + "ab" * 32 + ":" + "x" * 200}, "is not valid"),
        ({"wrapped_salt": None}, "is not valid"),
    ],
    ids=["another key", "empty seed", "unsealed salt", "seed too long", "no salt"],
)
def test_a_copy_that_is_not_this_environments_sealed_key_is_refused(lab, change, message):
    connection = _connection(lab, [lab.dev])

    with pytest.raises(GraphQLError, match=message) as raised:
        _grant(
            lab, connection, environment_keys=[environment_key(lab.dev, lab.agent, **change)]
        )

    assert _code(raised) == "invalid_environment_key"
    assert not AgentWorkflowGrant.objects.exists()
    assert not AgentEnvironmentKey.objects.exists()


def test_a_copy_for_an_environment_the_connection_does_not_cover_is_refused(lab):
    connection = _connection(lab, [lab.dev])
    _, [foreign] = e2e_app(lab, name="other", environments=["Development"])
    give_environment_key(lab.owner, foreign)

    for stray in (lab.staging, foreign):
        with pytest.raises(GraphQLError, match="does not cover") as raised:
            _grant(lab, connection, environment_keys=_keys(lab, [lab.dev, stray]))
        assert _code(raised) == "invalid_environment_key"
    assert not AgentWorkflowGrant.objects.exists()
    assert not AgentEnvironmentKey.objects.exists()


@pytest.mark.parametrize("held", ["never", "removed"])
def test_a_member_can_only_give_the_key_of_an_environment_they_hold(lab, held):
    connection = _connection(lab, [lab.dev])
    keys = EnvironmentKey.objects.filter(user=lab.owner, environment=lab.dev)
    if held == "never":
        keys.delete()
    else:
        keys.update(deleted_at=timezone.now())

    with pytest.raises(GraphQLError) as raised:
        _grant(lab, connection, environment_keys=_keys(lab, [lab.dev]))

    assert raised.value.message == NOT_HELD
    assert _code(raised) == "forbidden"
    assert not AgentEnvironmentKey.objects.exists()


def test_a_service_accounts_key_does_not_count_as_the_members(lab):
    account = ServiceAccount.objects.create(
        organisation=lab.organisation, name="ci", identity_key="00" * 32
    )
    connection = _connection(lab, [lab.dev])
    EnvironmentKey.objects.filter(user=lab.owner, environment=lab.dev).delete()
    EnvironmentKey.objects.create(
        environment=lab.dev,
        service_account=account,
        identity_key=lab.dev.identity_key,
        wrapped_seed="00",
        wrapped_salt="00",
    )

    with pytest.raises(GraphQLError, match=NOT_HELD):
        _grant(lab, connection, environment_keys=_keys(lab, [lab.dev]))


def _app_member(lab, environments):
    """A member without global access, assigned to the Agent and its first
    Workflow, who can reach the app and holds these environments' keys."""

    member = add_member(lab.organisation, "member")
    membership = AgentMembership.objects.create(agent=lab.agent, member=member)
    AgentWorkflowMembership.objects.create(
        workflow=lab.workflow, agent_membership=membership
    )
    lab.app.members.add(member)
    for environment in environments:
        give_environment_key(member, environment)
    return member


def test_a_member_without_global_access_grants_with_the_keys_they_hold(lab):
    member = _app_member(lab, [lab.dev, lab.staging])
    connection = _connection(lab, [lab.dev, lab.staging])

    grant = _grant(
        lab,
        connection,
        member=member,
        environment_keys=_keys(lab, [lab.dev, lab.staging]),
    )

    assert grant.is_active
    assert _held(lab.agent) == ["Development", "Staging"]
    assert {
        str(copy.created_by_id) for copy in AgentEnvironmentKey.objects.all()
    } == {str(member.id)}


def test_a_member_without_global_access_cannot_grant_an_environment_they_lack(lab):
    member = _app_member(lab, [lab.dev])
    connection = _connection(lab, [lab.dev, lab.staging])

    with pytest.raises(GraphQLError) as raised:
        _grant(
            lab,
            connection,
            member=member,
            environment_keys=_keys(lab, [lab.dev, lab.staging]),
        )

    assert _code(raised) == "forbidden"
    assert "Staging" not in raised.value.message
    assert not AgentWorkflowGrant.objects.exists()
    assert not AgentEnvironmentKey.objects.exists()


def test_an_app_with_server_side_encryption_takes_the_servers_copy_not_the_browsers(lab):
    app, [environment] = sse_app(lab, name="orders", environments=["Development"])
    connection = app_connection(lab, [environment], app=app)
    forged = {**environment_key(environment, lab.agent), "wrapped_seed": "forged"}

    without = _grant(lab, connection)
    AgentEnvironmentKey.objects.all().delete()
    with_keys = _grant(lab, connection, workflow=lab.second, environment_keys=[forged])

    assert without.is_active and with_keys.is_active
    [copy] = AgentEnvironmentKey.objects.filter(agent=lab.agent)
    assert copy.identity_key == environment.identity_key
    assert _opens(lab, copy) == (environment.seed, environment.salt)
    assert str(copy.created_by_id) == str(lab.owner.id)


def test_other_connections_are_granted_as_before(lab):
    lab.member = lab.owner
    connection = custom_connection(lab)

    granted = _grant(lab, connection)

    assert granted.is_active
    assert not AgentEnvironmentKey.objects.exists()


# --- Adding an environment to a Connection Workflows hold (R9) ---------------------


def _edit(lab, connection, environments, member=None, **options):
    return UpdateAgentAppConnectionMutation.mutate(
        None,
        info(member) if member else lab.info,
        connection_id=connection.id,
        environment_ids=[environment.id for environment in environments],
        **options,
    ).connection


def _covered(connection):
    return [environment.name for environment in connection_environments(connection)]


@pytest.fixture
def held(lab):
    """A Connection to Development that both Agents hold."""

    lab.connection = _connection(lab, [lab.dev])
    _grant(lab, lab.connection, environment_keys=_keys(lab, [lab.dev]))
    _grant(
        lab,
        lab.connection,
        workflow=lab.other_workflow,
        environment_keys=_keys(lab, [lab.dev], agent=lab.other_agent),
    )
    return lab


def _agent_keys(lab, environment, *agents):
    return [
        {**environment_key(environment, agent), "agent_id": str(agent.id)}
        for agent in agents
    ]


def test_an_environment_cannot_be_added_without_a_copy_for_each_agent(held):
    with pytest.raises(GraphQLError) as raised:
        _edit(held, held.connection, [held.dev, held.staging])

    assert _code(raised) == REQUIRED
    assert "'Staging'" in raised.value.message
    assert "'Development'" not in raised.value.message
    assert _covered(held.connection) == ["Development"]


def test_an_environment_is_added_with_a_copy_for_each_agent_that_holds_the_connection(held):
    _edit(
        held,
        held.connection,
        [held.dev, held.staging],
        agent_environment_keys=_agent_keys(
            held, held.staging, held.agent, held.other_agent
        ),
    )

    assert _covered(held.connection) == ["Development", "Staging"]
    assert _held(held.agent) == _held(held.other_agent) == ["Development", "Staging"]
    copy = AgentEnvironmentKey.objects.get(
        agent=held.other_agent, environment=held.staging
    )
    assert _opens(held, copy, held.other_keyring) == (held.staging.seed, held.staging.salt)


def test_a_copy_for_only_one_of_the_agents_is_not_enough(held):
    with pytest.raises(GraphQLError) as raised:
        _edit(
            held,
            held.connection,
            [held.dev, held.staging],
            agent_environment_keys=_agent_keys(held, held.staging, held.agent),
        )

    assert _code(raised) == REQUIRED
    assert _covered(held.connection) == ["Development"]
    assert _held(held.agent) == ["Development"]


def test_a_copy_has_to_name_an_agent_that_holds_the_connection(held):
    stranger, _, _ = create_agent(held.owner, name="Stranger")
    unnamed = [environment_key(held.staging, held.agent)]

    for keys in (
        unnamed,
        _agent_keys(held, held.staging, held.agent, held.other_agent, stranger),
    ):
        with pytest.raises(GraphQLError, match="does not hold this Connection") as raised:
            _edit(
                held, held.connection, [held.dev, held.staging], agent_environment_keys=keys
            )
        assert _code(raised) == "invalid_environment_key"
    assert _covered(held.connection) == ["Development"]
    assert not AgentEnvironmentKey.objects.filter(agent=stranger).exists()
    assert _held(held.agent) == ["Development"]


def test_a_copy_for_an_environment_the_member_cannot_see_does_not_name_it(lab):
    connection = _connection(lab, [lab.dev, lab.staging])
    _grant(lab, connection, environment_keys=_keys(lab, [lab.dev, lab.staging]))
    member = _app_member(lab, [lab.dev, lab.prod])

    with pytest.raises(GraphQLError) as raised:
        _edit(
            lab,
            connection,
            [lab.dev, lab.prod],
            member=member,
            agent_environment_keys=[
                *_agent_keys(lab, lab.prod, lab.agent),
                *_agent_keys(lab, lab.staging, lab.agent),
            ],
        )

    assert raised.value.message == NOT_HELD
    assert _code(raised) == "forbidden"
    assert _covered(connection) == ["Development", "Staging"]
    assert _held(lab.agent) == ["Development", "Staging"]


def test_an_environment_is_not_added_on_a_copy_a_lapsed_grant_left(lab):
    lapsed = _grant(
        lab,
        _connection(lab, [lab.staging]),
        environment_keys=_keys(lab, [lab.staging]),
    )
    connection = _connection(lab, [lab.dev])
    _grant(lab, connection, workflow=lab.second, environment_keys=_keys(lab, [lab.dev]))
    _expire(lapsed)

    with pytest.raises(GraphQLError) as raised:
        _edit(lab, connection, [lab.dev, lab.staging])
    assert _code(raised) == REQUIRED
    assert _covered(connection) == ["Development"]

    _edit(
        lab,
        connection,
        [lab.dev, lab.staging],
        agent_environment_keys=_agent_keys(lab, lab.staging, lab.agent),
    )
    assert _covered(connection) == ["Development", "Staging"]
    assert _held(lab.agent) == ["Development", "Staging"]


def test_a_connection_nobody_holds_takes_an_environment_freely(lab):
    connection = _connection(lab, [lab.dev])

    _edit(lab, connection, [lab.dev, lab.staging])

    assert _covered(connection) == ["Development", "Staging"]
    assert not AgentEnvironmentKey.objects.exists()


def test_the_argument_is_named_agent_environment_keys_in_graphql(held):
    document = """
    mutation($connection: ID!, $environments: [ID!], $keys: [AgentEnvironmentKeyInput!]) {
      updateAgentAppConnection(
        connectionId: $connection, environmentIds: $environments,
        agentEnvironmentKeys: $keys
      ) { connection { id } }
    }
    """
    variables = {
        "connection": str(held.connection.id),
        "environments": [str(held.dev.id), str(held.staging.id)],
    }

    refused = execute(held.owner, document, **variables)
    assert refused.errors[0].extensions == {"code": REQUIRED}
    edited = execute(
        held.owner,
        document,
        keys=[
            environment_key_variable(held.staging, agent, name_agent=True)
            for agent in (held.agent, held.other_agent)
        ],
        **variables,
    )

    assert edited.errors is None, edited.errors
    assert _held(held.agent) == ["Development", "Staging"]


# --- Approving a request (R9) ------------------------------------------------------


def _ask_for_app(lab, environments=("Development", "Staging")):
    return filed(
        ask(
            token_client(lab.keyring, lab.workflow, lab.owner),
            kind="setup",
            durationSeconds=3600,
            action={
                "type": "agent_connection.app_access",
                "version": 1,
                "appId": str(lab.app.id),
                "environments": list(environments),
                "access": "read",
            },
        )
    )


def _input_keys(lab, environments, **options):
    return {
        "environmentKeys": [
            environment_key_variable(environment, lab.agent, **options)
            for environment in environments
        ]
    }


def test_approving_app_access_stores_the_copies_the_reviewer_made(lab):
    agent_request = _ask_for_app(lab)

    approve(lab, agent_request, inputs=_input_keys(lab, [lab.dev, lab.staging]))

    agent_request.refresh_from_db()
    assert agent_request.status == AgentRequest.APPROVED
    assert agent_request.grant.is_active
    assert _held(lab.agent) == ["Development", "Staging"]
    copy = AgentEnvironmentKey.objects.get(agent=lab.agent, environment=lab.staging)
    assert _opens(lab, copy) == (lab.staging.seed, lab.staging.salt)
    assert str(copy.created_by_id) == str(lab.owner.id)
    # What the reviewer supplied is not kept on the request.
    kept = str(
        [
            agent_request.action,
            agent_request.applied_action,
            agent_request.progress,
            agent_request.resolution,
        ]
    )
    assert "ph:v1:" not in kept and "environmentKeys" not in kept


def test_a_member_without_global_access_approves_with_the_keys_they_hold(lab):
    member = _app_member(lab, [lab.dev, lab.staging])
    agent_request = _ask_for_app(lab)

    approve(
        lab,
        agent_request,
        member_info=info(member),
        inputs=_input_keys(lab, [lab.dev, lab.staging]),
    )

    agent_request.refresh_from_db()
    assert agent_request.status == AgentRequest.APPROVED
    assert agent_request.grant.is_active
    assert _held(lab.agent) == ["Development", "Staging"]
    assert {
        str(copy.created_by_id) for copy in AgentEnvironmentKey.objects.all()
    } == {str(member.id)}


def test_approving_app_access_without_the_copies_leaves_the_request_pending(lab):
    agent_request = _ask_for_app(lab)

    for inputs in (None, {}, _input_keys(lab, [lab.dev])):
        with pytest.raises(GraphQLError) as raised:
            approve(lab, agent_request, inputs=inputs)
        assert _code(raised) == REQUIRED

    agent_request.refresh_from_db()
    assert agent_request.status == AgentRequest.PENDING
    assert not AgentWorkflowGrant.objects.exists()
    assert not AgentConnection.objects.filter(app=lab.app).exists()
    assert not AgentEnvironmentKey.objects.exists()


def test_a_reviewers_copies_may_name_the_agent(lab):
    agent_request = _ask_for_app(lab, ["Development"])

    approve(lab, agent_request, inputs=_input_keys(lab, [lab.dev], name_agent=True))

    assert _held(lab.agent) == ["Development"]


@pytest.mark.parametrize(
    "keys",
    [
        "not a list",
        ["not an object"],
        [{"environmentId": "x"}],
        [{"environmentId": "x", "identityKey": "y", "wrappedSeed": "z", "wrappedSalt": 1}],
        [
            {
                "environmentId": "x",
                "identityKey": "y",
                "wrappedSeed": "z",
                "wrappedSalt": "w",
                "seed": "plain",
            }
        ],
    ],
    ids=["text", "text entry", "members missing", "member not text", "unknown member"],
)
def test_copies_that_are_not_in_the_agreed_form_are_refused(lab, keys):
    agent_request = _ask_for_app(lab, ["Development"])

    with pytest.raises(GraphQLError, match="inputs.environmentKeys must list"):
        approve(lab, agent_request, inputs={"environmentKeys": keys})

    assert not AgentWorkflowGrant.objects.exists()


def _expire(grant):
    AgentWorkflowGrant.objects.filter(id=grant.id).update(
        expires_at=timezone.now() - timedelta(minutes=1)
    )


def _ask_to_renew(lab, connection):
    return filed(
        ask(
            token_client(lab.keyring, lab.workflow, lab.owner),
            kind="access_change",
            durationSeconds=900,
            action={
                "type": "agent_grant.renew",
                "version": 1,
                "connectionId": str(connection.id),
            },
        )
    )


def test_renewing_an_expired_grant_takes_new_copies(lab):
    connection = _connection(lab, [lab.dev])
    grant = _grant(lab, connection, environment_keys=_keys(lab, [lab.dev]))
    _expire(grant)
    end_lapsed_access(AgentWorkflowGrant.objects.filter(id=grant.id))
    assert _held(lab.agent) == []
    agent_request = _ask_to_renew(lab, connection)

    with pytest.raises(GraphQLError) as raised:
        approve(lab, agent_request)
    assert _code(raised) == REQUIRED
    approve(lab, agent_request, inputs=_input_keys(lab, [lab.dev]))

    agent_request.refresh_from_db()
    assert agent_request.grant.is_active
    assert _held(lab.agent) == ["Development"]


def test_renewing_a_grant_still_in_force_needs_no_copy(lab):
    connection = _connection(lab, [lab.dev])
    _grant(
        lab,
        connection,
        environment_keys=_keys(lab, [lab.dev]),
        expires_at=(timezone.now() + timedelta(minutes=5)).isoformat(),
    )
    agent_request = _ask_to_renew(lab, connection)

    approve(lab, agent_request)

    assert _held(lab.agent) == ["Development"]


def test_a_renewal_of_another_kind_of_connection_takes_no_copies(lab):
    lab.member = lab.owner
    connection = custom_connection(lab)
    grant_custom(lab, connection)
    agent_request = _ask_to_renew(lab, connection)

    with pytest.raises(GraphQLError, match="inputs.environmentKeys is not accepted"):
        approve(lab, agent_request, inputs=_input_keys(lab, [lab.dev]))


# --- Copies end with the access (R10) ----------------------------------------------


def _revoke(lab, grant):
    RevokeAgentWorkflowGrantMutation.mutate(None, lab.info, grant_id=grant.id)


def test_revoking_the_only_grant_removes_the_agents_copies(held):
    grant = AgentWorkflowGrant.objects.get(workflow=held.workflow)

    _revoke(held, grant)

    assert _held(held.agent) == []
    # The other Agent still holds the Connection, and its copy.
    assert _held(held.other_agent) == ["Development"]


def test_a_copy_stays_while_another_workflow_of_the_agent_is_granted(held):
    second = _grant(held, held.connection, workflow=held.second)
    first = AgentWorkflowGrant.objects.get(workflow=held.workflow)

    _revoke(held, first)
    assert _held(held.agent) == ["Development"]

    _revoke(held, second)
    assert _held(held.agent) == []


def test_a_copy_stays_while_another_connection_covers_its_environment(lab):
    narrow = _connection(lab, [lab.dev])
    wide = _connection(lab, [lab.dev, lab.staging])
    first = _grant(lab, narrow, environment_keys=_keys(lab, [lab.dev]))
    second = _grant(lab, wide, environment_keys=_keys(lab, [lab.staging]))
    assert _held(lab.agent) == ["Development", "Staging"]

    _revoke(lab, second)
    assert _held(lab.agent) == ["Development"]

    _revoke(lab, first)
    assert _held(lab.agent) == []


def test_an_expired_grant_keeps_no_copy_once_it_is_ended(held):
    grant = AgentWorkflowGrant.objects.get(workflow=held.workflow)
    _expire(grant)
    # Still held until something ends the lapsed grant.
    assert _held(held.agent) == ["Development"]

    end_lapsed_access(AgentWorkflowGrant.objects.filter(organisation=held.organisation))

    assert _held(held.agent) == []
    assert _held(held.other_agent) == ["Development"]


def test_a_new_grant_does_not_reuse_the_copy_a_lapsed_grant_left(lab):
    connection = _connection(lab, [lab.dev])
    lapsed = _grant(lab, connection, environment_keys=_keys(lab, [lab.dev]))
    _expire(lapsed)
    # Nothing has ended it, so its copy is still stored.
    assert _held(lab.agent) == ["Development"]

    with pytest.raises(GraphQLError) as raised:
        _grant(lab, connection, workflow=lab.second)
    assert _code(raised) == REQUIRED
    assert not AgentWorkflowGrant.objects.active().exists()

    granted = _grant(
        lab, connection, workflow=lab.second, environment_keys=_keys(lab, [lab.dev])
    )
    assert granted.is_active
    assert _held(lab.agent) == ["Development"]


def test_an_expired_grant_does_not_keep_a_copy_another_grants_end_is_checking(lab):
    connection = _connection(lab, [lab.dev])
    lapsed = _grant(lab, connection, environment_keys=_keys(lab, [lab.dev]))
    live = _grant(lab, connection, workflow=lab.second)
    _expire(lapsed)

    _revoke(lab, live)

    assert _held(lab.agent) == []


def test_taking_an_environment_off_a_connection_removes_its_copies(lab):
    connection = _connection(lab, [lab.dev, lab.staging])
    _grant(lab, connection, environment_keys=_keys(lab, [lab.dev, lab.staging]))
    elsewhere = _connection(lab, [lab.staging])
    _grant(
        lab,
        elsewhere,
        workflow=lab.other_workflow,
        environment_keys=_keys(lab, [lab.staging], agent=lab.other_agent),
    )

    _edit(lab, connection, [lab.dev])

    assert _held(lab.agent) == ["Development"]
    # Another Agent's copy, under another Connection, is not this edit's to remove.
    assert _held(lab.other_agent) == ["Staging"]


def test_deleting_a_connection_removes_the_copies_it_was_the_reason_for(held):
    DeleteAgentConnectionMutation.mutate(None, held.info, connection_id=held.connection.id)

    assert not AgentEnvironmentKey.objects.exists()


def test_deleting_a_workflow_removes_the_copies_only_it_needed(held):
    DeleteAgentWorkflowMutation.mutate(None, held.info, workflow_id=held.workflow.id)

    assert _held(held.agent) == []
    assert _held(held.other_agent) == ["Development"]


def test_a_request_to_remove_the_connection_removes_the_copies(held):
    agent_request = filed(
        ask(
            token_client(held.keyring, held.workflow, held.owner),
            kind="connection_removal",
            action={
                "type": "agent_connection.remove",
                "version": 1,
                "connectionId": str(held.connection.id),
            },
        )
    )

    approve(held, agent_request)

    assert _held(held.agent) == []
    assert _held(held.other_agent) == ["Development"]
