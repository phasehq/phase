"""Agents take seats on Pro and Enterprise, like members.

They count against a license's seats, and on Phase Cloud they are billed through
Stripe at the member price. On Free they take no seat: Free has its own limit of
3 Agents (see test_plan_limits.py).
"""

from datetime import timedelta
from unittest.mock import patch
from uuid import uuid4

import pytest
from django.db import transaction
from django.test import RequestFactory, override_settings
from django.utils import timezone

import backend.quotas as quotas
from api.models import (
    ActivatedPhaseLicense,
    Agent,
    CustomUser,
    Organisation,
    OrganisationMember,
    OrganisationMemberInvite,
    Role,
    ServiceAccount,
)
from api.utils.agents import AgentPlanLimitReached, create_agent_with_default_workflow
from backend.schema import schema
from ee.billing.graphene.types import PlanTypeEnum
from ee.billing.utils import get_org_billable_seats, plan_for

from .agent_keys import new_agent_variables, server_held_keys

UPDATE_SEATS = "ee.billing.stripe.update_stripe_subscription_seats"


def _organisation(plan=Organisation.PRO_PLAN, name=None, **fields):
    return Organisation.objects.create(
        name=name or f"Agent seats {uuid4().hex[:6]}",
        identity_key="00" * 32,
        plan=plan,
        **fields,
    )


def _member(organisation, label="owner", managed_key="owner"):
    role, _ = Role.objects.get_or_create(
        organisation=organisation,
        managed_key=managed_key,
        defaults={"name": managed_key.title(), "is_default": True},
    )
    user = CustomUser.objects.create_user(
        username=f"seats-{label}-{uuid4().hex[:6]}",
        email=f"seats-{label}-{uuid4().hex[:6]}@example.com",
    )
    return OrganisationMember.objects.create(user=user, organisation=organisation, role=role)


def _agent(organisation, member, name=None):
    agent, _ = create_agent_with_default_workflow(
        organisation=organisation,
        name=name or f"Agent {uuid4().hex[:4]}",
        harness_type=Agent.OTHER,
        created_by=member,
        **server_held_keys(),
    )
    return agent


def _license(organisation, seats):
    now = timezone.now()
    return ActivatedPhaseLicense.objects.create(
        id=uuid4().hex,
        customer_name="Seats customer",
        organisation=organisation,
        plan=organisation.plan,
        seats=seats,
        metadata={},
        environment="test",
        license_type="test",
        signature_date=now.date(),
        issuing_authority="test",
        issued_at=now,
        expires_at=now + timedelta(days=30),
    )


def _execute(query, member, variables):
    request = RequestFactory().post("/graphql/")
    request.user = member.user
    return schema.execute(query, variables=variables, context_value=request)


# ---------------------------------------------------------------- seat counts


@pytest.mark.django_db
@pytest.mark.parametrize("plan", [Organisation.PRO_PLAN, Organisation.ENTERPRISE_PLAN])
def test_agents_take_seats_on_paid_plans(plan):
    organisation = _organisation(plan=plan)
    owner = _member(organisation)
    _member(organisation, "dev", "developer")
    first = _agent(organisation, owner)
    _agent(organisation, owner)
    first.status = Agent.DISABLED
    first.save(update_fields=["status"])
    _agent(organisation, owner).delete()

    # A disabled Agent keeps its seat; a deleted one gives it back.
    assert quotas.get_org_seats_used(organisation) == {
        "users": 2,
        "service_accounts": 0,
        "agents": 2,
        "total": 4,
    }
    assert get_org_billable_seats(organisation) == 4


@pytest.mark.django_db
def test_agents_take_no_seat_on_free():
    organisation = _organisation(plan=Organisation.FREE_PLAN)
    owner = _member(organisation)
    _agent(organisation, owner)
    _agent(organisation, owner)

    assert quotas.get_org_seats_used(organisation)["agents"] == 0
    assert quotas.get_org_seats_used(organisation)["total"] == 1
    assert get_org_billable_seats(organisation) == 1


@pytest.mark.django_db
def test_service_accounts_still_count_only_where_they_did():
    v2 = _organisation()
    v1 = _organisation()
    Organisation.objects.filter(id=v1.id).update(pricing_version=Organisation.PRICING_V1)
    v1.refresh_from_db()
    for organisation in (v1, v2):
        owner = _member(organisation)
        ServiceAccount.objects.create(name="ci", organisation=organisation)
        _agent(organisation, owner)

    assert quotas.get_org_seats_used(v2)["total"] == 2
    assert quotas.get_org_seats_used(v1)["total"] == 3
    assert get_org_billable_seats(v2) == 2
    assert get_org_billable_seats(v1) == 3


@pytest.mark.django_db
@pytest.mark.parametrize(
    "plan_type, plan",
    [
        (PlanTypeEnum.PRO, Organisation.PRO_PLAN),
        (PlanTypeEnum.ENTERPRISE, Organisation.ENTERPRISE_PLAN),
    ],
)
def test_upgrading_from_free_bills_the_agents_too(plan_type, plan):
    organisation = _organisation(plan=Organisation.FREE_PLAN)
    owner = _member(organisation)
    _agent(organisation, owner)
    _agent(organisation, owner)

    assert plan_for(plan_type) == plan
    # Checkout, plan changes and the price preview count for the plan being bought.
    assert get_org_billable_seats(organisation, plan=plan_for(plan_type)) == 3
    assert get_org_billable_seats(organisation) == 1


# ---------------------------------------------------------------- license seats


@pytest.mark.django_db
def test_an_agent_needs_a_free_seat_on_a_license():
    organisation = _organisation(plan=Organisation.ENTERPRISE_PLAN)
    owner = _member(organisation)
    _member(organisation, "dev", "developer")
    _license(organisation, seats=4)
    _agent(organisation, owner)
    _agent(organisation, owner)

    assert quotas.can_add_agent(organisation) is False
    with pytest.raises(AgentPlanLimitReached, match="There is no free seat for another Agent"):
        _agent(organisation, owner, "One too many")
    assert Agent.objects.filter(organisation=organisation, name="One too many").count() == 0

    Agent.objects.filter(organisation=organisation).first().delete()
    assert quotas.can_add_agent(organisation) is True
    _agent(organisation, owner, "Replacement")


@pytest.mark.django_db
def test_agents_use_the_seats_members_are_invited_into():
    organisation = _organisation(plan=Organisation.PRO_PLAN)
    owner = _member(organisation)
    _license(organisation, seats=3)
    _agent(organisation, owner)

    assert quotas.can_add_account(organisation, count=2) is False
    assert quotas.can_add_account(organisation, count=1) is True
    OrganisationMemberInvite.objects.create(
        organisation=organisation,
        invited_by=owner,
        invitee_email="new@example.com",
        expires_at=timezone.now() + timedelta(days=14),
    )
    # A pending invite holds its seat, so the Agent cannot take it.
    assert quotas.can_add_agent(organisation) is False
    assert quotas.can_add_account(organisation) is False


@pytest.mark.django_db
def test_the_graphql_mutation_says_why_no_agent_can_be_added():
    organisation = _organisation(plan=Organisation.ENTERPRISE_PLAN)
    owner = _member(organisation)
    _license(organisation, seats=1)

    result = _execute(
        """
        mutation(
          $organisationId: ID!, $identityKey: String!, $handlers: [AgentHandlerInput!]!
        ) {
          createAgent(
            organisationId: $organisationId, name: "Over", harnessType: "other",
            identityKey: $identityKey, handlers: $handlers
          ) {
            agent { id }
          }
        }
        """,
        owner,
        {"organisationId": str(organisation.id), **new_agent_variables(owner)},
    )

    assert [error.message for error in result.errors] == [
        "There is no free seat for another Agent: on the Enterprise plan each Agent "
        "takes a seat, like a member."
    ]


@pytest.mark.django_db
def test_the_plan_query_reports_agent_seats():
    organisation = _organisation(plan=Organisation.PRO_PLAN)
    owner = _member(organisation)
    _license(organisation, seats=10)
    _agent(organisation, owner)

    result = _execute(
        """
        query($organisationId: ID!) {
          organisationPlan(organisationId: $organisationId) {
            maxAgents
            seatLimit
            agentCount
            seatsUsed { users serviceAccounts agents total }
          }
          organisations { planDetail { seatsUsed { agents total } } }
        }
        """,
        owner,
        {"organisationId": str(organisation.id)},
    )

    assert result.errors is None, result.errors
    assert result.data["organisationPlan"] == {
        "maxAgents": None,
        "seatLimit": 10,
        "agentCount": 1,
        "seatsUsed": {"users": 1, "serviceAccounts": 0, "agents": 1, "total": 2},
    }
    assert result.data["organisations"] == [
        {"planDetail": {"seatsUsed": {"agents": 1, "total": 2}}}
    ]


@pytest.mark.django_db
def test_the_plan_query_says_whether_the_viewer_ever_created_an_agent():
    organisation = _organisation()
    owner = _member(organisation)
    colleague = _member(organisation, "admin", "admin")

    def has_created_agent(member):
        result = _execute(
            """
            query($organisationId: ID!) {
              organisationPlan(organisationId: $organisationId) { viewerHasCreatedAgent }
            }
            """,
            member,
            {"organisationId": str(organisation.id)},
        )
        assert result.errors is None, result.errors
        return result.data["organisationPlan"]["viewerHasCreatedAgent"]

    assert has_created_agent(owner) is False
    agent = _agent(organisation, owner)
    assert has_created_agent(owner) is True
    assert has_created_agent(colleague) is False

    # They have seen what an Agent costs, even once theirs is gone.
    agent.delete()
    assert has_created_agent(owner) is True


# ---------------------------------------------------------------- Stripe


@pytest.mark.django_db(transaction=True)
@override_settings(APP_HOST="cloud")
def test_adding_and_removing_an_agent_updates_the_stripe_seats():
    organisation = _organisation(stripe_subscription_id="sub_123")
    owner = _member(organisation)

    with patch(UPDATE_SEATS) as update_seats:
        agent = _agent(organisation, owner)
        assert update_seats.call_count == 1
        # Billed for the Agent it just saved
        assert get_org_billable_seats(update_seats.call_args.args[0]) == 2

        result = _execute(
            """
            mutation($agentId: ID!) { deleteAgent(agentId: $agentId) { ok } }
            """,
            owner,
            {"agentId": str(agent.id)},
        )
        assert result.errors is None, result.errors
        assert update_seats.call_count == 2
        assert get_org_billable_seats(update_seats.call_args.args[0]) == 1


@pytest.mark.django_db(transaction=True)
@override_settings(APP_HOST="cloud")
def test_stripe_is_only_told_once_the_agent_is_saved():
    organisation = _organisation(stripe_subscription_id="sub_123")
    owner = _member(organisation)

    with patch(UPDATE_SEATS) as update_seats:
        with pytest.raises(RuntimeError):
            with transaction.atomic():
                _agent(organisation, owner)
                assert update_seats.call_count == 0
                raise RuntimeError("rolled back")

    assert update_seats.call_count == 0
    assert not Agent.objects.filter(organisation=organisation).exists()


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize(
    "app_host, plan, subscription",
    [
        ("cloud", Organisation.FREE_PLAN, "sub_123"),
        ("self", Organisation.PRO_PLAN, "sub_123"),
        ("cloud", Organisation.PRO_PLAN, None),
    ],
)
def test_stripe_is_not_called_where_nothing_is_billed(app_host, plan, subscription):
    organisation = _organisation(plan=plan, stripe_subscription_id=subscription)
    owner = _member(organisation)

    with override_settings(APP_HOST=app_host), patch(UPDATE_SEATS) as update_seats:
        _agent(organisation, owner)

    assert update_seats.call_count == 0


@pytest.mark.django_db(transaction=True)
def test_an_invite_waits_for_an_agent_being_created_and_counts_it():
    import threading

    from django.db import connection

    organisation = _organisation(plan=Organisation.ENTERPRISE_PLAN)
    owner = _member(organisation)
    _license(organisation, seats=2)
    counted = threading.Event()
    release = threading.Event()
    outcome = {}

    from api.utils.agents import create_agent_workflow

    def slow_workflow(*args, **kwargs):
        # Called after the Agent's seat check, with the organisation row locked
        counted.set()
        release.wait(10)
        return create_agent_workflow(*args, **kwargs)

    def add_agent():
        try:
            with patch("api.utils.agents.create_agent_workflow", slow_workflow):
                _agent(organisation, owner, "Takes the last seat")
        finally:
            connection.close()

    def invite():
        try:
            OrganisationMemberInvite.objects.create(
                organisation=organisation,
                invited_by=owner,
                invitee_email="late@example.com",
                expires_at=timezone.now() + timedelta(days=14),
            )
            outcome["invite"] = "created"
        except ValueError as error:
            outcome["invite"] = str(error)
        finally:
            connection.close()

    agent_thread = threading.Thread(target=add_agent)
    agent_thread.start()
    assert counted.wait(10)
    invite_thread = threading.Thread(target=invite)
    invite_thread.start()
    invite_thread.join(1)
    # Still waiting for the Agent's transaction
    assert invite_thread.is_alive()
    release.set()
    agent_thread.join(10)
    invite_thread.join(10)

    assert outcome["invite"] == "Cannot add more users to this organisation's plan."
    assert Agent.objects.filter(organisation=organisation).count() == 1
    assert not OrganisationMemberInvite.objects.filter(organisation=organisation).exists()
