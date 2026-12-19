"""Agent tokens retired, and key copies given or relied on, while other
members change access at the same time.

Each side runs in its own thread and database connection, and is held by a stub
at the point where the other side has to wait for it.
"""

import threading
import time
from types import SimpleNamespace

import pytest
from django.db import connection as db_connection
from django.db import connections
from django.test import RequestFactory
from django.utils import timezone
from graphql import GraphQLError

import api.utils.agent_app_access as agent_app_access
import api.utils.agent_runtime as agent_runtime
import api.utils.agents as agent_utils
import backend.graphene.agents.mutations as agent_mutations
import backend.graphene.mutations.account as account_mutations
from api.models import (
    Agent,
    AgentEnvironmentKey,
    AgentHandler,
    AgentMembership,
    AgentToken,
    AgentWorkflow,
    AgentWorkflowGrant,
    AgentWorkflowMembership,
    CustomUser,
    Organisation,
    OrganisationMember,
    Role,
    SCIMUser,
)
from backend.graphene.agents.mutations import (
    AssignAgentMemberMutation,
    CreateAgentMutation,
    CreateAgentWorkflowMutation,
    DeleteAgentMutation,
    GrantAgentWorkflowMutation,
    MintAgentTokenMutation,
    RemoveAgentMemberMutation,
    RevokeAgentWorkflowGrantMutation,
    UpdateAgentHandlersMutation,
)
from backend.graphene.mutations.organisation import (
    TransferOrganisationOwnershipMutation,
    UpdateOrganisationMemberRole,
)
from ee.authentication.scim.utils import deactivate_scim_user

from .agent_keys import (
    e2e_app,
    environment_key,
    give_environment_key,
    new_agent_keys,
)
from .app_secrets import app_connection


AGENT_PERMISSIONS = {
    "permissions": {"Agents": ["create", "read", "update"]},
    "agent_permissions": {
        "AgentWorkflows": ["create", "read", "update", "delete"],
        "AgentTokens": ["create", "read", "delete"],
        "AgentRuntime": ["create"],
    },
}


def _info(member):
    request = RequestFactory().post("/graphql/")
    request.user = member.user
    return SimpleNamespace(context=request)


def _member(organisation, role, suffix):
    user = CustomUser.objects.create_user(
        username=f"concurrent-{suffix}", email=f"concurrent-{suffix}@example.com"
    )
    return OrganisationMember.objects.create(
        organisation=organisation, user=user, role=role, identity_key="11" * 32
    )


def _mint(member, workflow, name="laptop"):
    return MintAgentTokenMutation.mutate(
        None,
        _info(member),
        agent_id=workflow.agent_id,
        workflow_id=workflow.id,
        name=name,
    ).minted


def _demote(owner, member, role):
    return lambda: UpdateOrganisationMemberRole.mutate(
        None, _info(owner), member_id=member.id, role_id=role.id
    )


def _remove(member):
    return lambda: OrganisationMember.objects.get(id=member.id).delete()


def _live_tokens(member):
    return AgentToken.objects.filter(created_by=member, deleted_at__isnull=True)


class _Side(threading.Thread):
    """One member's change in its own connection, with its backend id known
    before it starts, so the other side can see when it waits on a lock."""

    def __init__(self, work):
        super().__init__(daemon=True)
        self.work = work
        self.backend = None
        self.started_work = threading.Event()
        self.outcome = None

    def run(self):
        try:
            with db_connection.cursor() as cursor:
                cursor.execute("SELECT pg_backend_pid()")
                self.backend = cursor.fetchone()[0]
            self.started_work.set()
            self.work()
            self.outcome = "done"
        except GraphQLError as exc:
            self.outcome = f"refused: {exc}"
        except Exception as exc:  # noqa: BLE001 - kept for the assertion
            self.outcome = f"failed: {exc!r}"
        finally:
            self.started_work.set()
            connections.close_all()


def _waits_on_a_lock(side, timeout=10):
    assert side.started_work.wait(15) and side.backend is not None, side.outcome
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with db_connection.cursor() as cursor:
            cursor.execute(
                "SELECT 1 FROM pg_locks WHERE pid = %s AND NOT granted", [side.backend]
            )
            if cursor.fetchone():
                return True
        if not side.is_alive():
            return False
        time.sleep(0.05)
    return False


@pytest.fixture
def space(transactional_db):
    organisation = Organisation.objects.create(
        name="Concurrent retirement organisation",
        identity_key="00" * 32,
        plan=Organisation.PRO_PLAN,
    )
    owner_role = Role.objects.create(
        name="Owner", organisation=organisation, is_default=True, managed_key="owner"
    )
    admin_role = Role.objects.create(
        name="Admin", organisation=organisation, is_default=True, managed_key="admin"
    )
    owner = _member(organisation, owner_role, "owner")
    created = CreateAgentMutation.mutate(
        None,
        _info(owner),
        organisation_id=organisation.id,
        name="Concurrent Agent",
        harness_type=Agent.CODEX,
        **new_agent_keys(owner),
    )
    second = CreateAgentWorkflowMutation.mutate(
        None, _info(owner), agent_id=created.agent.id, name="Second"
    ).workflow
    return SimpleNamespace(
        organisation=organisation,
        owner=owner,
        admin=_member(organisation, admin_role, "admin"),
        other_admin=_member(organisation, admin_role, "other-admin"),
        developer_role=Role.objects.create(
            name="Agent developer",
            organisation=organisation,
            permissions=AGENT_PERMISSIONS,
        ),
        workflows=sorted([created.default_workflow, second], key=lambda w: w.id),
    )


@pytest.mark.django_db(transaction=True)
def test_a_demotion_and_a_member_removal_at_once_both_complete(space, monkeypatch):
    # Minted in the reverse of key order, so the tokens are read that way.
    for workflow in reversed(space.workflows):
        _mint(space.admin, workflow, name=f"laptop {workflow.name}")
    holding, release = threading.Event(), threading.Event()
    real_move = agent_runtime.move_config_generation

    def held_after_the_first_lock(workflow_ids):
        real_move(workflow_ids)
        if threading.current_thread() is demotion and not holding.is_set():
            holding.set()
            release.wait(15)

    monkeypatch.setattr(
        agent_runtime, "move_config_generation", held_after_the_first_lock
    )
    demotion = _Side(_demote(space.owner, space.admin, space.developer_role))
    removal = _Side(_remove(space.other_admin))

    demotion.start()
    assert holding.wait(15), demotion.outcome
    removal.start()
    waited = _waits_on_a_lock(removal)
    release.set()
    demotion.join(30)
    removal.join(30)

    assert waited, removal.outcome
    assert demotion.outcome == "done", demotion.outcome
    assert removal.outcome == "done", removal.outcome
    assert not _live_tokens(space.admin).exists()
    demoted = OrganisationMember.objects.get(id=space.admin.id)
    assert demoted.role.name == space.developer_role.name
    assert OrganisationMember.objects.get(id=space.other_admin.id).deleted_at
    assert all(
        workflow.config_generation > 1
        for workflow in AgentWorkflow.objects.filter(
            id__in=[workflow.id for workflow in space.workflows]
        )
    )


@pytest.mark.django_db(transaction=True)
def test_a_demotion_and_an_agent_deletion_at_once_both_complete(space, monkeypatch):
    """Both remove the demoted Admin's copy of the Agent's key, and both lock
    the Agent's Workflows first."""

    agent = space.workflows[0].agent
    AgentHandler.objects.create(
        agent=agent, member=space.admin, wrapped_keyring="ph:v1:" + "ab" * 32 + ":copy"
    )
    _mint(space.admin, space.workflows[0], name="laptop")
    holding, release = threading.Event(), threading.Event()
    real_move = agent_runtime.move_config_generation

    def held_after_the_first_lock(workflow_ids):
        real_move(workflow_ids)
        if threading.current_thread() is deletion and not holding.is_set():
            holding.set()
            release.wait(15)

    monkeypatch.setattr(
        agent_runtime, "move_config_generation", held_after_the_first_lock
    )
    deletion = _Side(
        lambda: DeleteAgentMutation.mutate(None, _info(space.owner), agent_id=agent.id)
    )
    demotion = _Side(_demote(space.owner, space.admin, space.developer_role))

    deletion.start()
    assert holding.wait(15), deletion.outcome
    demotion.start()
    waited = _waits_on_a_lock(demotion)
    release.set()
    deletion.join(30)
    demotion.join(30)

    assert waited, demotion.outcome
    assert deletion.outcome == "done", deletion.outcome
    assert demotion.outcome == "done", demotion.outcome
    assert not AgentHandler.objects.filter(agent=agent).exists()
    assert not _live_tokens(space.admin).exists()


@pytest.mark.django_db(transaction=True)
def test_a_member_removed_while_given_a_copy_of_the_key_keeps_none(space, monkeypatch):
    agent = space.workflows[0].agent
    developer = _member(space.organisation, space.developer_role, "developer")
    membership = AgentMembership.objects.create(agent=agent, member=developer)
    holding, release = threading.Event(), threading.Event()
    real_recipients = agent_mutations.agent_key_recipients

    def held_after_the_membership_is_read(*arguments, **options):
        recipients = real_recipients(*arguments, **options)
        if threading.current_thread() is giving:
            holding.set()
            release.wait(15)
        return recipients

    monkeypatch.setattr(
        agent_mutations, "agent_key_recipients", held_after_the_membership_is_read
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
                    wrapped_keyring="ph:v1:" + "ab" * 32 + ":copy",
                )
                for member in (space.owner, space.admin, space.other_admin, developer)
            ],
        )
    )
    removal = _Side(
        lambda: RemoveAgentMemberMutation.mutate(
            None, _info(space.owner), membership_id=membership.id
        )
    )

    giving.start()
    assert holding.wait(15), giving.outcome
    removal.start()
    waited = _waits_on_a_lock(removal)
    release.set()
    giving.join(30)
    removal.join(30)

    assert waited, removal.outcome
    assert giving.outcome == "done", giving.outcome
    assert removal.outcome == "done", removal.outcome
    assert not AgentHandler.objects.filter(agent=agent, member=developer).exists()


COPY = "ph:v1:" + "ab" * 32 + ":copy"


def _refresh(space, agent, members):
    """A key refresh, as the Agents page sends one: a copy for each member who
    should hold the Agent's key."""

    return lambda: UpdateAgentHandlersMutation.mutate(
        None,
        _info(space.owner),
        organisation_id=space.organisation.id,
        handlers=[
            SimpleNamespace(agent_id=agent.id, member_id=member.id, wrapped_keyring=COPY)
            for member in members
        ],
    )


def _deactivate(member):
    scim_user = SCIMUser.objects.create(
        external_id=f"ext-{member.id}",
        organisation=member.organisation,
        user=member.user,
        org_member=member,
        email=member.user.email,
    )
    return lambda: deactivate_scim_user(SCIMUser.objects.get(id=scim_user.id))


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("removal", [_remove, _deactivate], ids=["removed", "deprovisioned"])
def test_a_key_refresh_and_a_member_removal_at_once_leave_the_member_no_copy(
    space, monkeypatch, removal
):
    """The refresh locks the members it gives copies to. The removal waits for
    it before it deletes the member's copies, and so deletes the new one too."""

    agent = space.workflows[0].agent
    AgentHandler.objects.create(agent=agent, member=space.other_admin, wrapped_keyring=COPY)
    holding, release = threading.Event(), threading.Event()
    real_recipients = agent_mutations.agent_key_recipients

    def held_once_the_members_are_locked(*arguments, **options):
        recipients = real_recipients(*arguments, **options)
        if threading.current_thread() is giving:
            holding.set()
            release.wait(15)
        return recipients

    monkeypatch.setattr(
        agent_mutations, "agent_key_recipients", held_once_the_members_are_locked
    )
    giving = _Side(_refresh(space, agent, (space.owner, space.admin, space.other_admin)))
    removing = _Side(removal(space.other_admin))

    giving.start()
    assert holding.wait(15), giving.outcome
    removing.start()
    waited = _waits_on_a_lock(removing)
    release.set()
    giving.join(30)
    removing.join(30)

    assert waited, removing.outcome
    assert giving.outcome == "done", giving.outcome
    assert removing.outcome == "done", removing.outcome
    assert OrganisationMember.objects.get(id=space.other_admin.id).deleted_at
    assert not AgentHandler.objects.filter(agent=agent, member=space.other_admin).exists()
    assert AgentHandler.objects.filter(agent=agent, member=space.admin).exists()


@pytest.mark.django_db(transaction=True)
def test_a_key_refresh_after_a_removal_has_locked_the_member_gives_them_nothing(
    space, monkeypatch
):
    """An assigned member: the removal locks their Agent memberships and then
    them, as the refresh does, so the refresh waits and then sees the removal."""

    agent = space.workflows[0].agent
    developer = _member(space.organisation, space.developer_role, "developer")
    AgentMembership.objects.create(agent=agent, member=developer)
    holding, release = threading.Event(), threading.Event()
    real_retire = agent_utils.retire_organisation_member_agent_access

    def held_once_locked(member, **options):
        if threading.current_thread() is removing:
            holding.set()
            release.wait(15)
        return real_retire(member, **options)

    monkeypatch.setattr(
        agent_utils, "retire_organisation_member_agent_access", held_once_locked
    )
    removing = _Side(_remove(developer))
    giving = _Side(
        _refresh(space, agent, (space.owner, space.admin, space.other_admin, developer))
    )

    removing.start()
    assert holding.wait(15), removing.outcome
    giving.start()
    waited = _waits_on_a_lock(giving)
    release.set()
    removing.join(30)
    giving.join(30)

    assert waited, giving.outcome
    assert removing.outcome == "done", removing.outcome
    # Its copy for the removed member is refused, so it is sent again without it.
    assert giving.outcome.startswith("refused"), giving.outcome
    assert not AgentHandler.objects.filter(agent=agent, member=developer).exists()


@pytest.mark.django_db(transaction=True)
def test_a_key_refresh_and_an_account_deletion_at_once_both_complete(
    space, monkeypatch
):
    """The deletion locks the member's Agent memberships before members, as
    the refresh does, so the refresh waits for it instead of deadlocking."""

    agent = space.workflows[0].agent
    developer = _member(space.organisation, space.developer_role, "developer")
    AgentMembership.objects.create(agent=agent, member=developer)
    holding, release = threading.Event(), threading.Event()
    real_blockers = account_mutations.compute_account_deletion_blockers

    def held_once_locked(user):
        if threading.current_thread() is deleting and db_connection.in_atomic_block:
            holding.set()
            release.wait(15)
        return real_blockers(user)

    monkeypatch.setattr(
        account_mutations, "compute_account_deletion_blockers", held_once_locked
    )
    monkeypatch.setattr(
        account_mutations, "require_fresh_session_graphql", lambda request: None
    )
    monkeypatch.setattr(account_mutations, "logout", lambda request: None)
    deleting = _Side(
        lambda: account_mutations.DeleteAccountMutation.mutate(None, _info(developer))
    )
    giving = _Side(_refresh(space, agent, (space.owner, space.admin, space.other_admin)))

    deleting.start()
    assert holding.wait(15), deleting.outcome
    giving.start()
    waited = _waits_on_a_lock(giving)
    release.set()
    deleting.join(30)
    giving.join(30)

    assert waited, giving.outcome
    assert deleting.outcome == "done", deleting.outcome
    assert giving.outcome == "done", giving.outcome
    assert not OrganisationMember.objects.filter(id=developer.id).exists()
    assert {
        str(member_id)
        for member_id in AgentHandler.objects.filter(agent=agent).values_list(
            "member_id", flat=True
        )
    } == {str(member.id) for member in (space.owner, space.admin, space.other_admin)}


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("tie", ["created the Agent", "assigned a member to it"])
def test_a_key_refresh_and_deleting_an_account_tied_to_the_agent_do_not_deadlock(
    space, monkeypatch, tie
):
    """The deletion also locks, before members, the Agents the account made
    and the memberships it assigned."""

    if tie == "created the Agent":
        agent = CreateAgentMutation.mutate(
            None,
            _info(space.admin),
            organisation_id=space.organisation.id,
            name="Admin's Agent",
            harness_type=Agent.CODEX,
            **new_agent_keys(space.admin),
        ).agent
        holders = (space.owner, space.admin, space.other_admin)
    else:
        agent = space.workflows[0].agent
        developer = _member(space.organisation, space.developer_role, "developer")
        AgentMembership.objects.create(
            agent=agent, member=developer, assigned_by=space.admin
        )
        holders = (space.owner, space.admin, space.other_admin, developer)
    holding, release = threading.Event(), threading.Event()
    real_blockers = account_mutations.compute_account_deletion_blockers

    def held_once_locked(user):
        if threading.current_thread() is deleting and db_connection.in_atomic_block:
            holding.set()
            release.wait(15)
        return real_blockers(user)

    monkeypatch.setattr(
        account_mutations, "compute_account_deletion_blockers", held_once_locked
    )
    monkeypatch.setattr(
        account_mutations, "require_fresh_session_graphql", lambda request: None
    )
    monkeypatch.setattr(account_mutations, "logout", lambda request: None)
    deleting = _Side(
        lambda: account_mutations.DeleteAccountMutation.mutate(None, _info(space.admin))
    )
    giving = _Side(_refresh(space, agent, holders))

    deleting.start()
    assert holding.wait(15), deleting.outcome
    giving.start()
    waited = _waits_on_a_lock(giving)
    release.set()
    deleting.join(30)
    giving.join(30)

    assert waited, giving.outcome
    assert deleting.outcome == "done", deleting.outcome
    assert not giving.outcome.startswith("failed"), giving.outcome


@pytest.mark.django_db(transaction=True)
def test_an_agent_created_while_an_admin_deletes_their_account_and_the_deletion_both_complete(
    space, monkeypatch
):
    holding, release = threading.Event(), threading.Event()
    real_blockers = account_mutations.compute_account_deletion_blockers

    def held_once_locked(user):
        if threading.current_thread() is deleting and db_connection.in_atomic_block:
            holding.set()
            release.wait(15)
        return real_blockers(user)

    monkeypatch.setattr(
        account_mutations, "compute_account_deletion_blockers", held_once_locked
    )
    monkeypatch.setattr(
        account_mutations, "require_fresh_session_graphql", lambda request: None
    )
    monkeypatch.setattr(account_mutations, "logout", lambda request: None)
    deleting = _Side(
        lambda: account_mutations.DeleteAccountMutation.mutate(
            None, _info(space.other_admin)
        )
    )
    keys = new_agent_keys(space.owner)
    creating = _Side(
        lambda: CreateAgentMutation.mutate(
            None,
            _info(space.owner),
            organisation_id=space.organisation.id,
            name="During a deletion",
            harness_type=Agent.CODEX,
            **keys,
        )
    )

    deleting.start()
    assert holding.wait(15), deleting.outcome
    creating.start()
    waited = _waits_on_a_lock(creating)
    release.set()
    deleting.join(30)
    creating.join(30)

    assert waited, creating.outcome
    assert deleting.outcome == "done", deleting.outcome
    assert not creating.outcome.startswith("failed"), creating.outcome


@pytest.mark.django_db(transaction=True)
def test_a_key_refresh_and_assigning_its_member_to_another_agent_both_complete(
    space, monkeypatch
):
    first = space.workflows[0].agent
    second = CreateAgentMutation.mutate(
        None,
        _info(space.owner),
        organisation_id=space.organisation.id,
        name="Second Agent",
        harness_type=Agent.CODEX,
        **new_agent_keys(space.owner),
    ).agent
    second_workflow = AgentWorkflow.objects.get(agent=second, deleted_at__isnull=True)
    user = CustomUser.objects.create_user(
        username="concurrent-target", email="concurrent-target@example.com"
    )
    # Sorts after every other member, so the refresh locks the Owner first.
    target = OrganisationMember.objects.create(
        id="ffffffff-ffff-4fff-bfff-ffffffffffff",
        organisation=space.organisation,
        user=user,
        role=space.developer_role,
        identity_key="11" * 32,
    )
    AgentMembership.objects.create(agent=first, member=target)
    holding, release = threading.Event(), threading.Event()
    real = agent_mutations._membership_workflows

    def held_once_the_target_is_locked(*arguments, **options):
        if threading.current_thread() is assigning:
            holding.set()
            release.wait(15)
        return real(*arguments, **options)

    monkeypatch.setattr(
        agent_mutations, "_membership_workflows", held_once_the_target_is_locked
    )
    assigning = _Side(
        lambda: AssignAgentMemberMutation.mutate(
            None,
            _info(space.owner),
            agent_id=second.id,
            member_id=target.id,
            workflow_ids=[second_workflow.id],
            wrapped_keyring=COPY,
        )
    )
    giving = _Side(
        _refresh(space, first, (space.owner, space.admin, space.other_admin, target))
    )

    assigning.start()
    assert holding.wait(15), assigning.outcome
    giving.start()
    waited = _waits_on_a_lock(giving)
    release.set()
    assigning.join(30)
    giving.join(30)

    assert waited, giving.outcome
    assert assigning.outcome == "done", assigning.outcome
    assert giving.outcome == "done", giving.outcome


@pytest.mark.django_db(transaction=True)
def test_a_member_removed_while_being_assigned_to_an_agent_is_not_assigned(
    space, monkeypatch
):
    """The assignment locks its target as the removal does, so it waits for the
    removal and then finds no member to assign."""

    agent = space.workflows[0].agent
    developer = _member(space.organisation, space.developer_role, "developer")
    holding, release = threading.Event(), threading.Event()
    real_retire = agent_utils.retire_organisation_member_agent_access

    def held_once_locked(member, **options):
        if threading.current_thread() is removing:
            holding.set()
            release.wait(15)
        return real_retire(member, **options)

    monkeypatch.setattr(
        agent_utils, "retire_organisation_member_agent_access", held_once_locked
    )
    removing = _Side(_remove(developer))
    assigning = _Side(
        lambda: AssignAgentMemberMutation.mutate(
            None,
            _info(space.owner),
            agent_id=agent.id,
            member_id=developer.id,
            workflow_ids=[space.workflows[0].id],
            wrapped_keyring=COPY,
        )
    )

    removing.start()
    assert holding.wait(15), removing.outcome
    assigning.start()
    waited = _waits_on_a_lock(assigning)
    release.set()
    removing.join(30)
    assigning.join(30)

    assert waited, assigning.outcome
    assert removing.outcome == "done", removing.outcome
    assert assigning.outcome == "refused: Organisation member not found"
    assert not AgentMembership.objects.filter(member=developer).exists()
    assert not AgentHandler.objects.filter(member=developer).exists()


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("removal", [_remove, _deactivate], ids=["removed", "deprovisioned"])
def test_a_member_removed_while_making_the_first_agent_keeps_no_access_to_it(
    space, monkeypatch, removal
):
    """With no Agent yet, the removal takes no lock before it retires the
    member. Its update waits for the creation, and it then retires what that
    creation gave them: the copy of the key and their membership."""

    Agent.objects.filter(organisation=space.organisation).update(
        deleted_at=timezone.now()
    )
    developer = _member(space.organisation, space.developer_role, "developer")
    keys = new_agent_keys(developer, server=False)
    holding, release = threading.Event(), threading.Event()
    real_create = agent_mutations.create_agent_with_default_workflow

    def held_once_the_members_are_locked(**options):
        if threading.current_thread() is creating:
            holding.set()
            release.wait(15)
        return real_create(**options)

    monkeypatch.setattr(
        agent_mutations,
        "create_agent_with_default_workflow",
        held_once_the_members_are_locked,
    )
    creating = _Side(
        lambda: CreateAgentMutation.mutate(
            None,
            _info(developer),
            organisation_id=space.organisation.id,
            name="First Agent",
            harness_type=Agent.CODEX,
            **keys,
        )
    )
    removing = _Side(removal(developer))

    creating.start()
    assert holding.wait(15), creating.outcome
    removing.start()
    waited = _waits_on_a_lock(removing)
    release.set()
    creating.join(30)
    removing.join(30)

    assert waited, removing.outcome
    assert creating.outcome == "done", creating.outcome
    assert removing.outcome == "done", removing.outcome
    first = Agent.objects.get(name="First Agent", deleted_at__isnull=True)
    assert AgentHandler.objects.filter(agent=first, member=space.owner).exists()
    assert not AgentHandler.objects.filter(member=developer).exists()
    assert not AgentMembership.objects.filter(
        member=developer, deleted_at__isnull=True
    ).exists()
    assert not AgentWorkflowMembership.objects.filter(
        agent_membership__member=developer, deleted_at__isnull=True
    ).exists()


@pytest.mark.django_db(transaction=True)
def test_an_agent_created_during_an_ownership_transfer_and_the_transfer_both_complete(
    space, monkeypatch
):
    """Both lock the organisation before any member."""

    holding, release = threading.Event(), threading.Event()
    real = agent_mutations._new_agent_handlers

    def held_once_the_organisation_is_locked(*arguments, **options):
        if threading.current_thread() is creating:
            holding.set()
            release.wait(15)
        return real(*arguments, **options)

    monkeypatch.setattr(
        agent_mutations, "_new_agent_handlers", held_once_the_organisation_is_locked
    )
    keys = new_agent_keys(space.admin)
    creating = _Side(
        lambda: CreateAgentMutation.mutate(
            None,
            _info(space.admin),
            organisation_id=space.organisation.id,
            name="During a transfer",
            harness_type=Agent.CODEX,
            **keys,
        )
    )
    transferring = _Side(
        lambda: TransferOrganisationOwnershipMutation.mutate(
            None,
            _info(space.owner),
            organisation_id=space.organisation.id,
            new_owner_id=space.other_admin.id,
        )
    )

    creating.start()
    assert holding.wait(15), creating.outcome
    transferring.start()
    waited = _waits_on_a_lock(transferring)
    release.set()
    creating.join(30)
    transferring.join(30)

    assert waited, transferring.outcome
    assert creating.outcome == "done", creating.outcome
    assert transferring.outcome == "done", transferring.outcome


def _grant(member, workflow, connection, **options):
    return GrantAgentWorkflowMutation.mutate(
        None,
        _info(member),
        workflow_id=workflow.id,
        connection_id=connection.id,
        **options,
    ).grant


@pytest.mark.django_db(transaction=True)
def test_a_grant_keeps_the_key_copy_it_relies_on_from_an_ending_grant(space, monkeypatch):
    """One Workflow is granted an environment whose key its Agent already
    holds, while the grant that key was stored for is revoked."""

    first, second = space.workflows
    agent = first.agent
    app, [environment] = e2e_app(space, environments=["Development"])
    give_environment_key(space.owner, environment)
    held, wanted = (app_connection(space, [environment], app=app) for _ in range(2))
    ending = _grant(
        space.owner,
        first,
        held,
        environment_keys=[environment_key(environment, agent)],
    )
    holding, release = threading.Event(), threading.Event()
    real_require = agent_app_access.require_agent_environment_keys

    def held_after_the_copy_is_found(*arguments):
        real_require(*arguments)
        if threading.current_thread() is granting:
            holding.set()
            release.wait(15)

    monkeypatch.setattr(
        agent_app_access, "require_agent_environment_keys", held_after_the_copy_is_found
    )
    granting = _Side(lambda: _grant(space.owner, second, wanted))
    revoking = _Side(
        lambda: RevokeAgentWorkflowGrantMutation.mutate(
            None, _info(space.owner), grant_id=ending.id
        )
    )

    granting.start()
    assert holding.wait(15), granting.outcome
    revoking.start()
    waited = _waits_on_a_lock(revoking)
    release.set()
    granting.join(30)
    revoking.join(30)

    assert waited, revoking.outcome
    assert granting.outcome == "done", granting.outcome
    assert revoking.outcome == "done", revoking.outcome
    assert AgentWorkflowGrant.objects.active().filter(
        workflow=second, connection=wanted
    ).exists()
    assert not AgentWorkflowGrant.objects.active().filter(workflow=first).exists()
    assert AgentEnvironmentKey.objects.filter(
        agent=agent, environment=environment
    ).exists()
