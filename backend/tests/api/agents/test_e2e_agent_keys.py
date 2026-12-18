"""An Agent's key is made in a browser. The server stores the public key and
one sealed copy per member who can reach the Agent, and holds a copy of its
own only when a member turns server-side key management on."""

from types import SimpleNamespace

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from graphql import GraphQLError
from rest_framework.test import APIRequestFactory, force_authenticate

from api.models import (
    Agent,
    AgentEnvironmentKey,
    AgentHandler,
    AgentMembership,
    AuditEvent,
    Organisation,
    OrganisationMember,
    Role,
)
from api.utils.agents import create_agent_with_default_workflow
from api.utils.crypto import ed25519_pk_to_kx
from api.utils.service_accounts import unwrap_server_managed_sa_keyring
from api.views.members import PublicMemberDetailView
from backend.graphene.agents.mutations import (
    AssignAgentMemberMutation,
    DeleteAgentMutation,
    MintAgentTokenMutation,
    RemoveAgentMemberMutation,
)
from backend.graphene.mutations.organisation import UpdateOrganisationMemberRole
from backend.schema import schema

from .agent_keys import (
    ACTIONS,
    CREATE_AGENT,
    add_member,
    create_agent,
    e2e_app,
    environment_key,
    execute,
    handler_variable,
    new_agent_holders,
    new_keyring,
    open_copy,
    seal_for_server,
    wrap_for_member,
    wrap_for_server,
)
from .custom_connections import info, use_test_server_keypair


@pytest.fixture
def org(db, monkeypatch):
    use_test_server_keypair(monkeypatch)
    organisation = Organisation.objects.create(
        name="Agent keys", identity_key="00" * 32, plan=Organisation.PRO_PLAN
    )
    return SimpleNamespace(
        organisation=organisation,
        owner=add_member(organisation, "owner", managed_key="owner"),
        admin=add_member(organisation, "admin", managed_key="admin"),
        developer=add_member(organisation, "developer"),
        other=add_member(organisation, "other"),
    )


def _copies(agent):
    return {
        str(member_id): wrapped
        for member_id, wrapped in AgentHandler.objects.filter(agent=agent).values_list(
            "member_id", "wrapped_keyring"
        )
    }


def _holders(agent):
    return set(_copies(agent))


def _ids(*members):
    return {str(member.id) for member in members}


def _create(creator, keyring=None, **changes):
    keyring = keyring or new_keyring()
    variables = {
        "org": str(creator.organisation_id),
        "name": "Ledger Agent",
        "identityKey": keyring.public_key,
        "handlers": [
            handler_variable(member, keyring) for member in new_agent_holders(creator)
        ],
        **changes,
    }
    return execute(creator, CREATE_AGENT, **variables)


def _refused(result, match):
    assert result.errors, result.data
    assert match in result.errors[0].message, result.errors
    return result.errors[0]


def _created_event(agent):
    return AuditEvent.objects.get(
        resource_id=str(agent.id), description__startswith="Created Agent"
    )


def _assign(actor, agent, workflow, target, **arguments):
    return AssignAgentMemberMutation.mutate(
        None,
        info(actor),
        agent_id=agent.id,
        member_id=target.id,
        workflow_ids=[workflow.id],
        **arguments,
    ).membership


# --- Creating an Agent (R1) ---------------------------------------------------


def test_a_new_agent_has_the_browsers_key_and_the_server_holds_no_copy(org):
    keyring = new_keyring()

    result = execute(
        org.developer,
        CREATE_AGENT,
        org=str(org.organisation.id),
        name="Ledger Agent",
        identityKey=keyring.public_key,
        handlers=[
            handler_variable(member, keyring)
            for member in (org.developer, org.owner, org.admin)
        ],
    )

    assert result.errors is None, result.errors
    created = result.data["createAgent"]["agent"]
    agent = Agent.objects.get(id=created["id"])
    assert agent.identity_key == keyring.public_key
    assert agent.server_wrapped_keyring is None
    assert agent.server_wrapped_recovery is None
    assert created["identityKey"] == keyring.public_key
    assert created["serverSideKeyManagementEnabled"] is False
    copies = _copies(agent)
    assert set(copies) == _ids(org.developer, org.owner, org.admin)
    for member in (org.developer, org.owner, org.admin):
        assert open_copy(copies[str(member.id)], member.test_keyring) == {
            "publicKey": keyring.public_key,
            "privateKey": keyring.private_key,
        }
    # The creator is shown their own copy, not another member's.
    assert created["wrappedKeyring"] == copies[str(org.developer.id)]
    assert _created_event(agent).new_values is None


def test_a_server_copy_given_at_creation_is_kept_once_it_opens_to_the_key(org):
    keyring = new_keyring()

    result = _create(
        org.owner, keyring, serverWrappedKeyring=wrap_for_server(keyring)
    )

    assert result.errors is None, result.errors
    agent = Agent.objects.get(id=result.data["createAgent"]["agent"]["id"])
    assert result.data["createAgent"]["agent"]["serverSideKeyManagementEnabled"] is True
    assert unwrap_server_managed_sa_keyring(
        agent.server_wrapped_keyring, agent.identity_key
    ) == {"publicKey": keyring.public_key, "privateKey": keyring.private_key}
    assert agent.server_wrapped_recovery is None
    assert _created_event(agent).new_values == {"server_side_key_management": True}


def test_only_an_owner_or_admin_gives_the_server_a_copy_at_creation(org):
    keyring = new_keyring()

    refused = _create(
        org.developer, keyring, serverWrappedKeyring=wrap_for_server(keyring)
    )

    assert "Only an Owner or Admin" in refused.errors[0].message
    assert not Agent.objects.filter(identity_key=keyring.public_key).exists()
    assert _create(
        org.admin, keyring, serverWrappedKeyring=wrap_for_server(keyring)
    ).errors is None


def test_a_server_copy_longer_than_a_sealed_keyring_is_refused(org):
    keyring = new_keyring()
    # It opens to the Agent's key, so only its length is wrong.
    padded = seal_for_server(keyring.json + " " * 1024)
    assert unwrap_server_managed_sa_keyring(padded, keyring.public_key)

    _refused(
        _create(org.owner, keyring, serverWrappedKeyring=padded),
        "serverWrappedKeyring does not hold this Agent's key",
    )
    assert not Agent.objects.filter(organisation=org.organisation).exists()
    agent, _, keyring = create_agent(org.owner)
    _refused(
        _enable(org.owner, agent, seal_for_server(keyring.json + " " * 1024)),
        "serverWrappedKeyring does not hold this Agent's key",
    )
    agent.refresh_from_db()
    assert agent.server_wrapped_keyring is None


@pytest.mark.parametrize("server_copy", ["another key", "not sealed", "sealed to a member", ""])
def test_a_server_copy_that_does_not_hold_the_key_creates_nothing(org, server_copy):
    keyring = new_keyring()
    value = {
        "another key": lambda: wrap_for_server(new_keyring()),
        "not sealed": lambda: "ph:v1:" + "ab" * 32 + ":not-a-ciphertext",
        "sealed to a member": lambda: wrap_for_member(keyring, org.owner),
        "": lambda: "",
    }[server_copy]()

    _refused(
        _create(org.owner, keyring, serverWrappedKeyring=value),
        "serverWrappedKeyring does not hold this Agent's key",
    )
    assert not Agent.objects.filter(organisation=org.organisation).exists()


def _not_a_curve_point():
    value = "01" + "00" * 31
    with pytest.raises(Exception):
        ed25519_pk_to_kx(value)
    return value


@pytest.mark.parametrize(
    "identity_key",
    ["", "zz" * 32, "ab" * 31, "ab" * 33, "AB" * 32, _not_a_curve_point],
    ids=["empty", "not hex", "short", "long", "upper case", "not a curve point"],
)
def test_an_identity_key_that_is_not_an_ed25519_public_key_creates_nothing(
    org, identity_key
):
    if callable(identity_key):
        identity_key = identity_key()

    _refused(
        _create(org.owner, identityKey=identity_key),
        "identityKey must be an Ed25519 public key",
    )
    assert not Agent.objects.filter(organisation=org.organisation).exists()


def test_an_upper_case_form_of_a_real_key_is_refused_too(org):
    keyring = new_keyring()

    _refused(
        _create(org.owner, keyring, identityKey=keyring.public_key.upper()),
        "identityKey must be an Ed25519 public key",
    )


def test_the_creator_must_hold_a_copy(org):
    keyring = new_keyring()

    for handlers in ([], [handler_variable(org.owner, keyring)]):
        _refused(
            _create(org.developer, keyring, handlers=handlers),
            "Your own copy of the Agent's key is missing",
        )
    assert not Agent.objects.filter(organisation=org.organisation).exists()


def test_one_member_cannot_be_given_two_copies(org):
    keyring = new_keyring()
    copy = handler_variable(org.owner, keyring)

    _refused(
        _create(org.owner, keyring, handlers=[copy, dict(copy)]),
        "A member is listed twice",
    )
    assert not AgentHandler.objects.exists()


def test_only_the_creator_and_members_who_reach_every_agent_get_a_copy(org):
    keyring = new_keyring()
    outsider = add_member(
        Organisation.objects.create(name="Elsewhere", identity_key="00" * 32),
        "outsider",
        managed_key="owner",
    )
    no_keys = add_member(org.organisation, "no-keys", managed_key="admin", identity=False)
    removed = add_member(org.organisation, "removed", managed_key="admin")
    OrganisationMember.objects.filter(id=removed.id).update(
        deleted_at="2026-01-01T00:00:00Z"
    )

    required = [
        handler_variable(member, keyring)
        for member in (org.developer, org.owner, org.admin)
    ]

    for refused in (org.other, outsider, removed):
        _refused(
            _create(
                org.developer,
                keyring,
                handlers=[*required, handler_variable(refused, keyring)],
            ),
            "can go only to a member with access to the Agent",
        )
    _refused(
        _create(
            org.developer,
            keyring,
            handlers=[
                *required,
                {"memberId": str(no_keys.id), "wrappedKeyring": "ph:v1:" + "ab" * 32 + ":x"},
            ],
        ),
        "can go only to a member with access to the Agent",
    )
    assert not Agent.objects.filter(organisation=org.organisation).exists()
    assert not AgentHandler.objects.exists()


def test_a_creator_without_account_keys_cannot_create_an_agent(org):
    keyring = new_keyring()
    OrganisationMember.objects.filter(id=org.owner.id).update(identity_key="")

    _refused(
        _create(
            org.owner,
            keyring,
            handlers=[{"memberId": str(org.owner.id), "wrappedKeyring": "ph:v1:" + "ab" * 32 + ":x"}],
        ),
        "can go only to a member with access to the Agent",
    )


@pytest.mark.parametrize(
    "wrapped",
    ["", "not sealed", "ph:v2:" + "ab" * 32 + ":x", "ph:v1:" + "ab" * 32 + ":" + "x" * 1024],
    ids=["empty", "not sealed", "another version", "too long"],
)
def test_a_copy_that_is_not_a_sealed_value_creates_nothing(org, wrapped):
    _refused(
        _create(
            org.owner,
            handlers=[{"memberId": str(org.owner.id), "wrappedKeyring": wrapped}],
        ),
        "wrappedKeyring must be a keyring sealed to its member",
    )
    assert not Agent.objects.filter(organisation=org.organisation).exists()


def test_an_agent_named_in_a_copy_is_ignored_at_creation(org):
    other_agent, _, _ = create_agent(org.owner, name="Other")
    keyring = new_keyring()

    result = _create(
        org.owner,
        keyring,
        handlers=[
            handler_variable(member, keyring, agent=other_agent)
            for member in (org.owner, org.admin)
        ],
    )

    assert result.errors is None, result.errors
    created = Agent.objects.get(id=result.data["createAgent"]["agent"]["id"])
    assert _holders(created) == _ids(org.owner, org.admin)
    assert AgentHandler.objects.filter(agent=other_agent).count() == 2


@pytest.mark.parametrize(
    "creator, left_out",
    [
        ("owner", "admin"),
        ("admin", "owner"),
        ("developer", "owner"),
        ("developer", "admin"),
    ],
)
def test_an_agent_is_not_created_without_a_copy_for_every_owner_and_admin(
    org, creator, left_out
):
    keyring = new_keyring()
    holders = {org.owner, org.admin, getattr(org, creator)} - {getattr(org, left_out)}

    _refused(
        _create(
            getattr(org, creator),
            keyring,
            handlers=[handler_variable(member, keyring) for member in holders],
        ),
        "Every Owner and Admin needs a copy of the Agent's key. Reload the page and try again.",
    )
    assert not Agent.objects.filter(organisation=org.organisation).exists()
    assert not AgentHandler.objects.exists()
    assert not AgentMembership.objects.exists()


def test_members_who_reach_every_agent_without_account_keys_need_no_copy(org):
    add_member(org.organisation, "pending", managed_key="admin", identity=False)
    removed = add_member(org.organisation, "removed", managed_key="admin")
    OrganisationMember.objects.filter(id=removed.id).update(
        deleted_at="2026-01-01T00:00:00Z"
    )

    result = _create(org.developer)

    assert result.errors is None, result.errors
    created = Agent.objects.get(id=result.data["createAgent"]["agent"]["id"])
    assert _holders(created) == _ids(org.developer, org.owner, org.admin)


def test_creating_an_agent_locks_the_organisation_before_any_member(org):
    with CaptureQueriesContext(connection) as queries:
        assert _create(org.developer).errors is None

    locks = [
        query["sql"] for query in queries.captured_queries if "FOR UPDATE" in query["sql"]
    ]
    assert locks, "createAgent takes no row locks"
    assert 'FROM "api_organisation"' in locks[0], locks[0]
    assert any('FROM "api_organisationmember"' in sql for sql in locks[1:])


def test_the_helper_still_makes_a_server_held_key_when_given_none(org):
    agent, _ = create_agent_with_default_workflow(
        organisation=org.organisation,
        name="Server managed",
        harness_type=Agent.OTHER,
        created_by=org.owner,
    )

    assert unwrap_server_managed_sa_keyring(
        agent.server_wrapped_keyring, agent.identity_key
    )["publicKey"] == agent.identity_key
    assert agent.server_wrapped_recovery
    assert not AgentHandler.objects.filter(agent=agent).exists()


# --- Copies follow reach (R2) -------------------------------------------------


@pytest.fixture
def shared(org):
    """An Agent the developer made, held by them, the Owner and the Admin,
    and a second one the Owner made."""

    org.agent, org.workflow, org.keyring = create_agent(
        org.developer, org.owner, org.admin
    )
    org.second, org.second_workflow, org.second_keyring = create_agent(
        org.owner, org.admin, name="Second"
    )
    return org


def test_a_removed_member_loses_their_copy_and_nobody_else_does(shared):
    membership = _assign(
        shared.developer,
        shared.agent,
        shared.workflow,
        shared.other,
        wrapped_keyring=wrap_for_member(shared.keyring, shared.other),
    )
    assert _holders(shared.agent) == _ids(
        shared.developer, shared.owner, shared.admin, shared.other
    )

    RemoveAgentMemberMutation.mutate(
        None, info(shared.owner), membership_id=membership.id
    )

    assert _holders(shared.agent) == _ids(shared.developer, shared.owner, shared.admin)
    assert _holders(shared.second) == _ids(shared.owner, shared.admin)


def test_ending_a_membership_keeps_the_copy_of_a_member_who_reaches_every_agent(shared):
    membership = AgentMembership.objects.create(agent=shared.agent, member=shared.admin)

    membership.delete()

    assert str(shared.admin.id) in _holders(shared.agent)


@pytest.mark.parametrize("leaver", ["developer", "admin"])
def test_a_member_who_leaves_the_organisation_loses_every_copy(shared, leaver):
    member = getattr(shared, leaver)

    member.delete()

    assert not AgentHandler.objects.filter(member=member).exists()
    assert str(shared.owner.id) in _holders(shared.agent)
    assert str(shared.owner.id) in _holders(shared.second)


def test_retiring_a_members_agent_access_drops_their_copies(shared):
    # What deprovisioning a member and deleting an account call.
    shared.admin.retire_agent_access()

    assert not AgentHandler.objects.filter(member=shared.admin).exists()


def _demote_over_graphql(actor, member, role):
    UpdateOrganisationMemberRole.mutate(
        None, info(actor), member_id=member.id, role_id=role.id
    )


def _demote_over_rest(actor, member, role):
    request = APIRequestFactory().put(
        f"/public/v1/members/{member.id}/", {"role_id": str(role.id)}, format="json"
    )
    force_authenticate(
        request,
        user=actor.user,
        token={
            "auth_type": "User",
            "org_member": actor,
            "service_account": None,
            "organisation": actor.organisation,
            "org_only": True,
        },
    )
    response = PublicMemberDetailView.as_view()(request, member_id=member.id)
    assert response.status_code == 200, response.data


@pytest.mark.parametrize(
    "demote", [_demote_over_graphql, _demote_over_rest], ids=["graphql", "rest"]
)
def test_an_admin_made_a_developer_keeps_only_the_copies_of_agents_they_are_assigned_to(
    shared, demote
):
    AgentMembership.objects.create(agent=shared.second, member=shared.admin)
    assert AgentHandler.objects.filter(member=shared.admin).count() == 2

    demote(shared.owner, shared.admin, shared.developer.role)

    assert _holders(shared.agent) == _ids(shared.developer, shared.owner)
    assert _holders(shared.second) == _ids(shared.owner, shared.admin)


def test_a_role_change_that_keeps_reach_keeps_the_copies(shared):
    # The developer is assigned to the Agent they made, whatever their role.
    other_role = Role.objects.create(
        organisation=shared.organisation,
        name="Another developer role",
        permissions=shared.developer.role.permissions,
    )

    _demote_over_graphql(shared.owner, shared.developer, other_role)

    assert _holders(shared.agent) == _ids(shared.developer, shared.owner, shared.admin)


def test_deleting_an_agent_removes_every_copy_of_its_key_and_of_environment_keys(shared):
    _, [environment] = e2e_app(shared, environments=["Development"])
    AgentEnvironmentKey.objects.create(
        agent=shared.agent,
        environment=environment,
        **{
            name: value
            for name, value in environment_key(environment, shared.agent).items()
            if name != "environment_id"
        },
    )

    DeleteAgentMutation.mutate(None, info(shared.owner), agent_id=shared.agent.id)

    assert not AgentHandler.objects.filter(agent=shared.agent).exists()
    assert not AgentEnvironmentKey.objects.filter(agent=shared.agent).exists()
    assert _holders(shared.second) == _ids(shared.owner, shared.admin)


# --- Assigning a member (R3) --------------------------------------------------


def test_assigning_a_member_stores_their_copy(shared):
    wrapped = wrap_for_member(shared.keyring, shared.other)

    _assign(shared.developer, shared.agent, shared.workflow, shared.other, wrapped_keyring=wrapped)

    stored = AgentHandler.objects.get(agent=shared.agent, member=shared.other)
    assert stored.wrapped_keyring == wrapped
    assert open_copy(stored.wrapped_keyring, shared.other.test_keyring)["privateKey"] == (
        shared.keyring.private_key
    )


def test_a_copy_given_on_assignment_replaces_the_one_that_was_there(shared):
    AgentHandler.objects.create(
        agent=shared.agent, member=shared.other, wrapped_keyring="ph:v1:" + "ab" * 32 + ":old"
    )
    wrapped = wrap_for_member(shared.keyring, shared.other)

    _assign(shared.owner, shared.agent, shared.workflow, shared.other, wrapped_keyring=wrapped)

    assert list(
        AgentHandler.objects.filter(agent=shared.agent, member=shared.other).values_list(
            "wrapped_keyring", flat=True
        )
    ) == [wrapped]


def test_a_member_cannot_be_assigned_without_a_copy_when_the_server_holds_none(shared):
    with pytest.raises(GraphQLError, match="needs their own copy of the Agent's key"):
        _assign(shared.owner, shared.agent, shared.workflow, shared.other)

    assert not AgentMembership.objects.filter(
        agent=shared.agent, member=shared.other
    ).exists()


def test_a_member_with_account_keys_needs_a_copy_when_the_server_holds_the_key_too(org):
    agent, workflow, keyring = create_agent(org.owner, server=True)

    with pytest.raises(GraphQLError, match="needs their own copy of the Agent's key"):
        _assign(org.owner, agent, workflow, org.other)

    assert not AgentMembership.objects.filter(agent=agent, member=org.other).exists()
    _assign(
        org.owner,
        agent,
        workflow,
        org.other,
        wrapped_keyring=wrap_for_member(keyring, org.other),
    )
    assert open_copy(
        AgentHandler.objects.get(agent=agent, member=org.other).wrapped_keyring,
        org.other.test_keyring,
    )["privateKey"] == keyring.private_key


def test_no_copy_is_needed_for_a_member_without_account_keys_when_the_server_holds_the_key(
    org,
):
    agent, workflow, _ = create_agent(org.owner, server=True)
    pending = add_member(org.organisation, "pending", identity=False)

    _assign(org.owner, agent, workflow, pending)

    assert AgentMembership.objects.filter(
        agent=agent, member=pending, deleted_at__isnull=True
    ).exists()
    assert not AgentHandler.objects.filter(agent=agent, member=pending).exists()


def test_a_member_without_account_keys_cannot_be_given_a_copy(shared):
    no_keys = add_member(shared.organisation, "no-keys", identity=False)

    with pytest.raises(GraphQLError, match="can go only to a member with access"):
        _assign(
            shared.owner,
            shared.agent,
            shared.workflow,
            no_keys,
            wrapped_keyring="ph:v1:" + "ab" * 32 + ":x",
        )

    assert not AgentHandler.objects.filter(member=no_keys).exists()
    assert not AgentMembership.objects.filter(member=no_keys).exists()


def test_only_a_member_who_holds_the_key_can_give_a_copy(shared):
    newcomer = add_member(shared.organisation, "newcomer", managed_key="admin")

    with pytest.raises(GraphQLError, match="only if you hold it yourself"):
        _assign(
            newcomer,
            shared.agent,
            shared.workflow,
            shared.other,
            wrapped_keyring=wrap_for_member(new_keyring(), shared.other),
        )

    assert not AgentHandler.objects.filter(member=shared.other).exists()
    assert not AgentMembership.objects.filter(member=shared.other).exists()


def test_a_copy_given_on_assignment_must_be_a_sealed_value(shared):
    with pytest.raises(GraphQLError, match="wrappedKeyring must be a keyring sealed"):
        _assign(
            shared.owner, shared.agent, shared.workflow, shared.other, wrapped_keyring=""
        )

    assert not AgentMembership.objects.filter(member=shared.other).exists()


# --- Giving copies to members who gained reach (R4) ---------------------------


UPDATE_HANDLERS = """
mutation($org: ID!, $handlers: [AgentHandlerInput!]!) {
  updateAgentHandlers(organisationId: $org, handlers: $handlers) { ok }
}
"""


def _update_handlers(actor, handlers):
    return execute(
        actor, UPDATE_HANDLERS, org=str(actor.organisation_id), handlers=handlers
    )


def _full_set(agent, keyring, *members):
    """A copy for each member listed, as the Console sends the whole set."""

    return [handler_variable(member, keyring, agent=agent) for member in members]


def test_a_holder_gives_a_promoted_member_the_key_of_every_agent(shared):
    promoted = add_member(shared.organisation, "promoted", managed_key="admin")

    result = _update_handlers(
        shared.owner,
        [
            *_full_set(
                shared.agent,
                shared.keyring,
                shared.developer,
                shared.owner,
                shared.admin,
                promoted,
            ),
            *_full_set(
                shared.second, shared.second_keyring, shared.owner, shared.admin, promoted
            ),
        ],
    )

    assert result.errors is None, result.errors
    assert result.data == {"updateAgentHandlers": {"ok": True}}
    for agent, keyring in (
        (shared.agent, shared.keyring),
        (shared.second, shared.second_keyring),
    ):
        copy = AgentHandler.objects.get(agent=agent, member=promoted)
        assert open_copy(copy.wrapped_keyring, promoted.test_keyring)["privateKey"] == (
            keyring.private_key
        )
    assert _holders(shared.agent) == _ids(
        shared.developer, shared.owner, shared.admin, promoted
    )
    assert _holders(shared.second) == _ids(shared.owner, shared.admin, promoted)


def test_the_copies_listed_replace_those_stored(shared):
    listed = _full_set(
        shared.agent, shared.keyring, shared.developer, shared.owner, shared.admin
    )

    result = _update_handlers(shared.owner, listed)

    assert result.errors is None, result.errors
    assert _copies(shared.agent) == {
        copy["memberId"]: copy["wrappedKeyring"] for copy in listed
    }
    # Another Agent's copies are not touched.
    assert _holders(shared.second) == _ids(shared.owner, shared.admin)


def test_a_copy_of_a_member_left_out_who_should_not_hold_one_is_removed(shared):
    # A copy left behind, of a member who no longer reaches the Agent
    AgentHandler.objects.create(
        agent=shared.agent, member=shared.other, wrapped_keyring="ph:v1:" + "ab" * 32 + ":x"
    )

    result = _update_handlers(
        shared.owner,
        _full_set(
            shared.agent, shared.keyring, shared.developer, shared.owner, shared.admin
        ),
    )

    assert result.errors is None, result.errors
    assert _holders(shared.agent) == _ids(shared.developer, shared.owner, shared.admin)


@pytest.mark.parametrize("left_out", ["developer", "owner", "admin"])
def test_a_list_that_leaves_out_a_member_who_should_hold_a_copy_stores_nothing(
    shared, left_out
):
    before = _copies(shared.agent)
    promoted = add_member(shared.organisation, "promoted", managed_key="admin")
    members = [
        member
        for member in (shared.developer, shared.owner, shared.admin, promoted)
        if member != getattr(shared, left_out)
    ]

    _refused(
        _update_handlers(shared.owner, _full_set(shared.agent, shared.keyring, *members)),
        "Every member with access to the Agent needs a copy of its key. Reload the "
        "page and try again.",
    )

    assert _copies(shared.agent) == before
    assert not _given_events(shared.agent).exists()


def test_a_list_for_one_agent_that_leaves_out_a_member_stores_nothing_for_any(shared):
    promoted = add_member(shared.organisation, "promoted", managed_key="admin")
    before = {_agent.id: _copies(_agent) for _agent in (shared.agent, shared.second)}

    _refused(
        _update_handlers(
            shared.owner,
            [
                *_full_set(
                    shared.agent,
                    shared.keyring,
                    shared.developer,
                    shared.owner,
                    shared.admin,
                    promoted,
                ),
                *_full_set(shared.second, shared.second_keyring, shared.owner, shared.admin),
            ],
        ),
        "Every member with access to the Agent needs a copy of its key",
    )

    assert {
        _agent.id: _copies(_agent) for _agent in (shared.agent, shared.second)
    } == before


def test_no_copy_is_written_for_a_deleted_agent(shared):
    listed = _full_set(
        shared.second, shared.second_keyring, shared.owner, shared.admin
    )
    DeleteAgentMutation.mutate(None, info(shared.owner), agent_id=shared.second.id)

    _refused(_update_handlers(shared.owner, listed), "only if you hold it yourself")

    assert not AgentHandler.objects.filter(agent=shared.second).exists()


def test_the_agents_named_are_locked_before_their_copies_are_written(shared):
    with CaptureQueriesContext(connection) as queries:
        result = _update_handlers(
            shared.owner,
            _full_set(
                shared.agent, shared.keyring, shared.developer, shared.owner, shared.admin
            ),
        )
    assert result.errors is None, result.errors

    statements = [query["sql"] for query in queries.captured_queries]
    agent_lock = next(
        index
        for index, sql in enumerate(statements)
        if sql.startswith('SELECT "api_agent".') and "FOR UPDATE" in sql
    )
    first_write = next(
        index
        for index, sql in enumerate(statements)
        if sql.startswith(("DELETE", "INSERT")) and "api_agenthandler" in sql
    )
    assert agent_lock < first_write


def test_an_assigned_member_can_be_given_a_copy(shared):
    AgentMembership.objects.create(agent=shared.second, member=shared.other)

    result = _update_handlers(
        shared.owner,
        _full_set(
            shared.second, shared.second_keyring, shared.owner, shared.admin, shared.other
        ),
    )

    assert result.errors is None, result.errors
    assert str(shared.other.id) in _holders(shared.second)


def test_every_copy_has_to_name_its_agent(shared):
    _refused(
        _update_handlers(shared.owner, [handler_variable(shared.admin, shared.keyring)]),
        "Each copy must name its Agent",
    )


def test_the_caller_has_to_hold_the_key_of_each_agent_named(shared):
    before = _copies(shared.second)
    elsewhere = Organisation.objects.create(name="Elsewhere", identity_key="00" * 32)
    their_owner = add_member(elsewhere, "their-owner", managed_key="owner")
    theirs, _, their_keyring = create_agent(their_owner, name="Theirs")

    # The developer holds the first Agent's key, not the second's.
    _refused(
        _update_handlers(
            shared.developer,
            [
                handler_variable(shared.admin, shared.keyring, agent=shared.agent),
                handler_variable(shared.admin, shared.second_keyring, agent=shared.second),
            ],
        ),
        "only if you hold it yourself",
    )
    # An Agent of another organisation, whatever its key.
    _refused(
        _update_handlers(
            shared.owner, [handler_variable(shared.admin, their_keyring, agent=theirs)]
        ),
        "only if you hold it yourself",
    )
    assert _copies(shared.second) == before
    assert _holders(theirs) == _ids(their_owner)
    # Not even with a row that says the caller holds that Agent's key.
    AgentHandler.objects.create(
        agent=theirs, member=shared.owner, wrapped_keyring="ph:v1:" + "ab" * 32 + ":x"
    )
    _refused(
        _update_handlers(
            shared.owner, [handler_variable(shared.admin, their_keyring, agent=theirs)]
        ),
        "only if you hold it yourself",
    )
    assert _holders(theirs) == _ids(their_owner, shared.owner)


def test_a_copy_goes_only_to_a_member_who_reaches_the_agent(shared):
    before = _copies(shared.agent)
    no_keys = add_member(shared.organisation, "no-keys", managed_key="admin", identity=False)
    outsider = add_member(
        Organisation.objects.create(name="Outside", identity_key="00" * 32),
        "outsider",
        managed_key="owner",
    )
    removed = add_member(shared.organisation, "removed", managed_key="admin")
    OrganisationMember.objects.filter(id=removed.id).update(
        deleted_at="2026-01-01T00:00:00Z"
    )
    # Assigned to the second Agent only.
    AgentMembership.objects.create(agent=shared.second, member=shared.other)

    required = _full_set(
        shared.agent, shared.keyring, shared.developer, shared.owner, shared.admin
    )

    for target in (shared.other, outsider, removed):
        _refused(
            _update_handlers(
                shared.owner,
                [*required, handler_variable(target, shared.keyring, agent=shared.agent)],
            ),
            "can go only to a member with access to the Agent",
        )
    _refused(
        _update_handlers(
            shared.owner,
            [
                *required,
                {
                    "agentId": str(shared.agent.id),
                    "memberId": str(no_keys.id),
                    "wrappedKeyring": "ph:v1:" + "ab" * 32 + ":x",
                },
            ],
        ),
        "can go only to a member with access to the Agent",
    )
    assert _copies(shared.agent) == before


def test_one_refused_copy_stores_none_of_them(shared):
    promoted = add_member(shared.organisation, "promoted", managed_key="admin")

    _refused(
        _update_handlers(
            shared.owner,
            [
                *_full_set(
                    shared.agent,
                    shared.keyring,
                    shared.developer,
                    shared.owner,
                    shared.admin,
                    promoted,
                ),
                handler_variable(shared.other, shared.keyring, agent=shared.agent),
            ],
        ),
        "can go only to a member with access to the Agent",
    )
    _refused(
        _update_handlers(
            shared.owner,
            [
                handler_variable(promoted, shared.keyring, agent=shared.agent),
                handler_variable(promoted, shared.keyring, agent=shared.agent),
            ],
        ),
        "A member is listed twice",
    )
    _refused(
        _update_handlers(
            shared.owner,
            [
                handler_variable(promoted, shared.keyring, agent=shared.agent),
                {
                    "agentId": str(shared.second.id),
                    "memberId": str(promoted.id),
                    "wrappedKeyring": "not sealed",
                },
            ],
        ),
        "wrappedKeyring must be a keyring sealed",
    )

    assert not AgentHandler.objects.filter(member=promoted).exists()


def _holder(shared, label, permissions):
    """A member assigned to the first Agent who holds a copy of its key."""

    member = add_member(shared.organisation, label, permissions=permissions)
    AgentMembership.objects.create(agent=shared.agent, member=member)
    AgentHandler.objects.create(
        agent=shared.agent,
        member=member,
        wrapped_keyring=wrap_for_member(shared.keyring, member),
    )
    return member


@pytest.mark.parametrize(
    "permissions, message",
    [
        (
            {
                "permissions": {"Agents": ["read"]},
                "agent_permissions": {"AgentMemberships": ACTIONS},
            },
            "permission to update this Agent",
        ),
        (
            {"permissions": {"Agents": ACTIONS}, "agent_permissions": {}},
            "permission to create AgentMemberships",
        ),
    ],
    ids=["cannot update the Agent", "cannot add members"],
)
def test_a_holder_who_could_not_assign_a_member_cannot_replace_a_copy(
    shared, permissions, message
):
    holder = _holder(shared, "holder", permissions)
    before = _copies(shared.agent)
    junk = {
        "agentId": str(shared.agent.id),
        "memberId": str(shared.owner.id),
        "wrappedKeyring": "ph:v1:" + "ab" * 32 + ":junk",
    }

    _refused(_update_handlers(holder, [junk]), message)

    assert _copies(shared.agent) == before
    assert not _given_events(shared.agent).exists()


def _given_events(agent):
    return AuditEvent.objects.filter(
        resource_id=str(agent.id), description__contains="a copy of the key"
    )


def test_giving_copies_is_audited_by_agent_and_member_without_the_copies(shared):
    promoted = add_member(shared.organisation, "promoted", managed_key="admin")
    copies = [
        *_full_set(
            shared.agent,
            shared.keyring,
            shared.developer,
            shared.owner,
            shared.admin,
            promoted,
        ),
        *_full_set(shared.second, shared.second_keyring, shared.owner, shared.admin, promoted),
    ]

    assert _update_handlers(shared.owner, copies).errors is None

    [first] = _given_events(shared.agent)
    [second] = _given_events(shared.second)
    assert (first.event_type, first.resource_type) == (AuditEvent.UPDATE, AuditEvent.AGENT)
    assert "Ledger Agent" in first.description
    assert first.resource_metadata == {
        "member_ids": sorted(_ids(shared.developer, shared.owner, shared.admin, promoted))
    }
    assert second.resource_metadata == {
        "member_ids": sorted(_ids(shared.owner, shared.admin, promoted))
    }
    assert str(first.actor_id) == str(shared.owner.id)
    kept = str(
        [
            (event.description, event.resource_metadata, event.old_values, event.new_values)
            for event in (first, second)
        ]
    )
    assert "ph:v1:" not in kept


def test_a_member_of_another_organisation_cannot_use_this_one(shared):
    outsider = add_member(
        Organisation.objects.create(name="Outside", identity_key="00" * 32),
        "outsider",
        managed_key="owner",
    )

    result = execute(
        outsider,
        UPDATE_HANDLERS,
        org=str(shared.organisation.id),
        handlers=[handler_variable(shared.admin, shared.keyring, agent=shared.agent)],
    )

    _refused(result, "You don't have access to this organisation")


# --- Server-side key management (R7) ------------------------------------------


ENABLE = """
mutation($agent: ID!, $keyring: String!) {
  enableAgentServerSideKeyManagement(agentId: $agent, serverWrappedKeyring: $keyring) {
    agent { id serverSideKeyManagementEnabled }
  }
}
"""


def _enable(actor, agent, keyring):
    return execute(actor, ENABLE, agent=str(agent.id), keyring=keyring)


def _audited(agent):
    return AuditEvent.objects.filter(
        resource_id=str(agent.id),
        description__contains="Enabled server-side key management",
    )


@pytest.mark.parametrize("role", ["owner", "admin"])
def test_an_owner_or_admin_turns_server_side_key_management_on(shared, role):
    with pytest.raises(GraphQLError, match="not held by the server"):
        MintAgentTokenMutation.mutate(
            None,
            info(shared.owner),
            agent_id=shared.agent.id,
            workflow_id=shared.workflow.id,
            name="before",
        )

    result = _enable(getattr(shared, role), shared.agent, wrap_for_server(shared.keyring))

    assert result.errors is None, result.errors
    assert result.data["enableAgentServerSideKeyManagement"]["agent"] == {
        "id": str(shared.agent.id),
        "serverSideKeyManagementEnabled": True,
    }
    shared.agent.refresh_from_db()
    assert unwrap_server_managed_sa_keyring(
        shared.agent.server_wrapped_keyring, shared.agent.identity_key
    )["privateKey"] == shared.keyring.private_key
    assert shared.agent.server_wrapped_recovery is None
    assert _audited(shared.agent).count() == 1
    # The server can now mint, and members keep their copies.
    minted = MintAgentTokenMutation.mutate(
        None,
        info(shared.owner),
        agent_id=shared.agent.id,
        workflow_id=shared.workflow.id,
        name="after",
    ).minted
    assert minted.full_token.split(":")[3] == shared.keyring.kx_public_key
    assert _holders(shared.agent) == _ids(shared.developer, shared.owner, shared.admin)


def test_turning_it_on_again_changes_nothing(shared):
    assert _enable(shared.owner, shared.agent, wrap_for_server(shared.keyring)).errors is None
    again = wrap_for_server(shared.keyring)

    result = _enable(shared.admin, shared.agent, again)

    assert result.errors is None, result.errors
    shared.agent.refresh_from_db()
    assert shared.agent.server_wrapped_keyring == again
    assert _audited(shared.agent).count() == 1


@pytest.mark.parametrize("keyring", ["another key", "sealed to a member", "not sealed", ""])
def test_a_value_that_does_not_open_to_the_agents_key_is_not_stored(shared, keyring):
    value = {
        "another key": lambda: wrap_for_server(shared.second_keyring),
        "sealed to a member": lambda: wrap_for_member(shared.keyring, shared.owner),
        "not sealed": lambda: "ph:v1:" + "ab" * 32 + ":not-a-ciphertext",
        "": lambda: "",
    }[keyring]()

    _refused(
        _enable(shared.owner, shared.agent, value),
        "serverWrappedKeyring does not hold this Agent's key",
    )
    shared.agent.refresh_from_db()
    assert shared.agent.server_wrapped_keyring is None
    assert not _audited(shared.agent).exists()


def test_a_keyring_whose_private_half_was_swapped_is_not_stored(shared):
    forged = seal_for_server(
        '{"publicKey":"%s","privateKey":"%s"}'
        % (shared.keyring.public_key, shared.second_keyring.private_key)
    )

    _refused(
        _enable(shared.owner, shared.agent, forged),
        "serverWrappedKeyring does not hold this Agent's key",
    )
    shared.agent.refresh_from_db()
    assert shared.agent.server_wrapped_keyring is None


def test_a_member_who_is_not_an_owner_or_admin_cannot_turn_it_on(shared):
    value = wrap_for_server(shared.keyring)
    reader = add_member(
        shared.organisation,
        "reader",
        permissions={"permissions": {"Agents": ["read"]}, "agent_permissions": {}},
    )
    AgentMembership.objects.create(agent=shared.agent, member=reader)

    # Not assigned to the Agent.
    _refused(_enable(shared.other, shared.agent, value), "permission to update this Agent")
    # Assigned, without the permission to update Agents.
    _refused(_enable(reader, shared.agent, value), "permission to update this Agent")
    # Assigned, with it, and holding the key: the developer who made the Agent.
    _refused(_enable(shared.developer, shared.agent, value), "Only an Owner or Admin")
    shared.agent.refresh_from_db()
    assert shared.agent.server_wrapped_keyring is None
    assert not _audited(shared.agent).exists()


# --- What GraphQL shows (R11) -------------------------------------------------


AGENTS = """
query($org: ID!) {
  agents(organisationId: $org) {
    id identityKey serverSideKeyManagementEnabled wrappedKeyring
  }
}
"""


def _listed(member):
    result = execute(member, AGENTS, org=str(member.organisation_id))
    assert result.errors is None, result.errors
    return {agent["id"]: agent for agent in result.data["agents"]}


def test_each_member_is_shown_only_their_own_copy(shared):
    copies = _copies(shared.agent)
    newcomer = add_member(shared.organisation, "newcomer", managed_key="admin")
    assert len(set(copies.values())) == 3

    for member in (shared.developer, shared.owner, shared.admin):
        listed = _listed(member)[str(shared.agent.id)]
        assert listed["wrappedKeyring"] == copies[str(member.id)]
        assert listed["identityKey"] == shared.keyring.public_key
        assert listed["serverSideKeyManagementEnabled"] is False
    # An Admin who was given no copy sees the Agent and no key.
    assert _listed(newcomer)[str(shared.agent.id)]["wrappedKeyring"] is None
    # The developer does not reach the second Agent at all.
    assert str(shared.second.id) not in _listed(shared.developer)


def test_listing_more_agents_takes_no_more_queries(shared):
    def listed():
        with CaptureQueriesContext(connection) as queries:
            agents = _listed(shared.owner)
        return agents, len(queries)

    _, baseline = listed()
    for number in range(3):
        create_agent(shared.owner, name=f"Another {number}")
    agents, grown = listed()

    assert len(agents) == 5
    assert all(agent["wrappedKeyring"] for agent in agents.values())
    assert grown == baseline


def test_no_type_lists_key_copies(shared):
    graphql_schema = schema.graphql_schema

    assert not {"AgentHandlerType", "AgentEnvironmentKeyType"} & set(
        graphql_schema.type_map
    )
    agent_fields = set(graphql_schema.get_type("AgentType").fields)
    assert {"identityKey", "serverSideKeyManagementEnabled", "wrappedKeyring"} <= agent_fields
    assert not {"handlers", "environmentKeys", "serverWrappedKeyring"} & agent_fields
    for type_name, hidden in (
        ("EnvironmentType", {"agentKeys"}),
        ("OrganisationMemberType", {"agentHandlers", "agentenvironmentkeySet"}),
        ("AgentWorkflowGrantType", {"environmentKeys"}),
        ("AgentConnectionType", {"environmentKeys"}),
    ):
        assert not hidden & set(graphql_schema.get_type(type_name).fields), type_name
    # Of everything an Agent operation returns, only the Agent carries a
    # copy of a key, and none carries an environment's.
    returned = {
        name: set(graphql_type.fields)
        for name, graphql_type in graphql_schema.type_map.items()
        if "Agent" in name
        and hasattr(graphql_type, "fields")
        and not name.endswith("Input")
    }
    assert {
        name for name, fields in returned.items() if "wrappedKeyring" in fields
    } == {"AgentType"}
    assert not {
        name
        for name, fields in returned.items()
        if {"wrappedSeed", "wrappedSalt"} & fields
    }


CUSTODY = """
query($org: ID!) {
  agents(organisationId: $org) {
    id keyRecipients { id identityKey } missingKeyCopies
  }
}
"""


def _custody(member):
    result = execute(member, CUSTODY, org=str(member.organisation_id))
    assert result.errors is None, result.errors
    return {agent["id"]: agent for agent in result.data["agents"]}


def _recipients(listed):
    return {(item["id"], item["identityKey"]) for item in listed["keyRecipients"]}


def _keys(*members):
    return {(str(member.id), member.identity_key) for member in members}


def test_a_holder_who_may_share_the_key_is_told_who_should_hold_it(shared):
    promoted = add_member(shared.organisation, "promoted", managed_key="admin")
    add_member(shared.organisation, "pending", managed_key="admin", identity=False)
    AgentMembership.objects.create(agent=shared.second, member=shared.other)
    # A copy left behind counts for nothing
    AgentHandler.objects.create(
        agent=shared.agent, member=shared.other, wrapped_keyring="ph:v1:" + "ab" * 32 + ":x"
    )

    listed = _custody(shared.owner)

    first, second = listed[str(shared.agent.id)], listed[str(shared.second.id)]
    assert _recipients(first) == _keys(
        shared.developer, shared.owner, shared.admin, promoted
    )
    assert first["missingKeyCopies"] == 1
    assert _recipients(second) == _keys(shared.owner, shared.admin, promoted, shared.other)
    assert second["missingKeyCopies"] == 2


def test_no_copy_is_missing_once_the_holder_has_shared_the_key(shared):
    promoted = add_member(shared.organisation, "promoted", managed_key="admin")
    assert _custody(shared.owner)[str(shared.agent.id)]["missingKeyCopies"] == 1

    assert (
        _update_handlers(
            shared.owner,
            [
                *_full_set(
                    shared.agent,
                    shared.keyring,
                    shared.developer,
                    shared.owner,
                    shared.admin,
                    promoted,
                ),
                *_full_set(
                    shared.second, shared.second_keyring, shared.owner, shared.admin, promoted
                ),
            ],
        ).errors
        is None
    )

    assert {
        agent_id: agent["missingKeyCopies"]
        for agent_id, agent in _custody(shared.owner).items()
    } == {str(shared.agent.id): 0, str(shared.second.id): 0}


@pytest.mark.parametrize(
    "permissions",
    [
        {
            "permissions": {"Agents": ["read"]},
            "agent_permissions": {"AgentMemberships": ACTIONS},
        },
        {"permissions": {"Agents": ACTIONS}, "agent_permissions": {}},
    ],
    ids=["cannot update the Agent", "cannot add members"],
)
def test_a_holder_who_may_not_share_the_key_is_told_nothing(shared, permissions):
    holder = _holder(shared, "holder", permissions)
    add_member(shared.organisation, "promoted", managed_key="admin")

    listed = _custody(holder)[str(shared.agent.id)]

    assert listed["keyRecipients"] == []
    assert listed["missingKeyCopies"] == 0


def test_a_member_who_holds_no_copy_is_told_nothing(shared):
    newcomer = add_member(shared.organisation, "newcomer", managed_key="admin")

    for listed in _custody(newcomer).values():
        assert listed["keyRecipients"] == []
        assert listed["missingKeyCopies"] == 0


def test_telling_who_should_hold_keys_takes_no_more_queries_for_more_agents(shared):
    def listed():
        with CaptureQueriesContext(connection) as queries:
            agents = _custody(shared.owner)
        return agents, len(queries)

    _, baseline = listed()
    for number in range(3):
        create_agent(shared.owner, name=f"Another {number}")
    for number in range(3):
        add_member(shared.organisation, f"admin-{number}", managed_key="admin")
        AgentMembership.objects.create(
            agent=shared.agent, member=add_member(shared.organisation, f"dev-{number}")
        )
    agents, grown = listed()

    assert len(agents) == 5
    assert {agent_id: agent["missingKeyCopies"] for agent_id, agent in agents.items()} == {
        agent_id: 6 if agent_id == str(shared.agent.id) else 3 for agent_id in agents
    }
    assert grown == baseline
