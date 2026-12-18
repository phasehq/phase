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
from graphql import GraphQLError

import api.utils.agent_app_access as agent_app_access
import api.utils.agent_runtime as agent_runtime
import backend.graphene.agents.mutations as agent_mutations
from api.models import (
    Agent,
    AgentEnvironmentKey,
    AgentHandler,
    AgentMembership,
    AgentToken,
    AgentWorkflow,
    AgentWorkflowGrant,
    CustomUser,
    Organisation,
    OrganisationMember,
    Role,
)
from backend.graphene.agents.mutations import (
    CreateAgentMutation,
    CreateAgentWorkflowMutation,
    DeleteAgentMutation,
    GrantAgentWorkflowMutation,
    MintAgentTokenMutation,
    RemoveAgentMemberMutation,
    RevokeAgentWorkflowGrantMutation,
    UpdateAgentHandlersMutation,
)
from backend.graphene.mutations.organisation import UpdateOrganisationMemberRole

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
        "AgentSessions": ["create", "read", "delete"],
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
