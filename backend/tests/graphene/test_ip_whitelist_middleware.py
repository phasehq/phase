"""IPWhitelistMiddleware checks every organisation a request names. It refuses
signed-out requests, but a mutation that ends the session itself (account
deletion, SSO enforcement) must still return its result."""

from types import SimpleNamespace
from unittest.mock import ANY, MagicMock, patch

import graphene
import pytest
from django.contrib.auth.models import AnonymousUser
from graphql import GraphQLError

from api.models import NetworkAccessPolicy, Organisation, OrganisationMember
from backend.graphene.middleware import (
    IPRestrictedError,
    IPWhitelistMiddleware,
    OrgSSOEnforcementMiddleware,
    org_refuses_session,
)
from backend.schema import schema as phase_schema

M = "backend.graphene.middleware"


class EndSession(graphene.Mutation):
    ok = graphene.Boolean()

    def mutate(root, info):
        info.context.user = AnonymousUser()  # what logout(request) does
        return EndSession(ok=True)


class Query(graphene.ObjectType):
    ping = graphene.Boolean()

    def resolve_ping(root, info):
        return True


class Mutation(graphene.ObjectType):
    end_session = EndSession.Field()


schema = graphene.Schema(query=Query, mutation=Mutation)


def _execute(query, user):
    return schema.execute(
        query,
        context_value=SimpleNamespace(user=user),
        middleware=[IPWhitelistMiddleware()],
    )


def test_signed_out_requests_are_refused():
    result = _execute("{ ping }", AnonymousUser())

    assert [error.message for error in result.errors] == ["Authentication required"]


def test_a_mutation_that_ends_the_session_returns_its_result():
    result = _execute(
        "mutation { endSession { ok } }", MagicMock(is_authenticated=True)
    )

    assert result.errors is None
    assert result.data == {"endSession": {"ok": True}}


# ──────────────────────────────────────────────────────────────────────
# Which organisations are checked
# ──────────────────────────────────────────────────────────────────────

HERE, ELSEWHERE = "198.51.100.7", "203.0.113.0/24"
FREE, PRO, ENTERPRISE = (
    Organisation.FREE_PLAN,
    Organisation.PRO_PLAN,
    Organisation.ENTERPRISE_PLAN,
)

# org id: (plan, the member's own policy, the global policy)
MEMBER_OF = {
    "allowed": (PRO, HERE, None),
    "blocked": (PRO, ELSEWHERE, None),
    "no-policies": (PRO, None, None),
    "free": (FREE, ELSEWHERE, ELSEWHERE),
    "pro-global": (PRO, None, ELSEWHERE),
    "enterprise-global": (ENTERPRISE, None, ELSEWHERE),
}


def _policies(ips):
    return [SimpleNamespace(get_ip_list=lambda: [ips])] if ips else []


@pytest.fixture
def lookups():
    """A user at HERE, in the organisations of MEMBER_OF but not "someone-elses"."""

    def get_org(id):
        if id not in MEMBER_OF and id != "someone-elses":
            raise Organisation.DoesNotExist
        plan = MEMBER_OF.get(id, (PRO,))[0]
        return SimpleNamespace(id=id, name=f"{id} name", plan=plan)

    def get_member(organisation_id, user_id, deleted_at__isnull):
        if organisation_id not in MEMBER_OF or not deleted_at__isnull:
            raise OrganisationMember.DoesNotExist
        member = MagicMock()
        own = MEMBER_OF[organisation_id][1]
        member.network_policies.filter.return_value = _policies(own)
        return member

    with patch.object(Organisation, "objects") as orgs, patch.object(
        OrganisationMember, "objects"
    ) as members, patch.object(NetworkAccessPolicy, "objects") as policies, patch(
        f"{M}.get_client_ip", return_value=HERE
    ):
        orgs.get.side_effect = get_org
        members.get.side_effect = get_member
        policies.filter.side_effect = lambda organisation_id, is_global: _policies(
            is_global and MEMBER_OF[organisation_id][2]
        )
        yield SimpleNamespace(orgs=orgs)


def _request():
    return SimpleNamespace(user=MagicMock(is_authenticated=True))


def _resolve(*names, request=None, **kwargs):
    """Resolve a field whose arguments name these organisations."""
    info = SimpleNamespace(context=request or _request(), path=MagicMock())
    with patch.object(OrgSSOEnforcementMiddleware, "_org_ids", return_value={*names}):
        return IPWhitelistMiddleware().resolve(
            lambda root, info, **kwargs: "resolved",
            None,
            info,
            **(kwargs or {"env_id": "env-1"}),
        )


@pytest.mark.parametrize(
    "names",
    [("blocked",), ("allowed", "blocked"), ("blocked", "no-policies")],
    ids="+".join,
)
def test_refused_if_any_named_organisation_refuses_the_address(lookups, names):
    with pytest.raises(IPRestrictedError, match="blocked name"):
        _resolve(*names)


@pytest.mark.parametrize("name", ["allowed", "no-policies", "free", "pro-global"])
def test_let_in(lookups, name):
    assert _resolve(name) == "resolved"


def test_global_policies_apply_on_the_enterprise_plan(lookups):
    with pytest.raises(IPRestrictedError, match="enterprise-global name"):
        _resolve("enterprise-global")


def test_the_resolver_decides_about_unknown_and_unnamed_organisations(lookups):
    assert _resolve("no-such-org") == "resolved"
    assert _resolve() == "resolved"


def test_a_non_member_is_only_refused_by_organisation_id(lookups):
    """An invitee names the organisation by their invite before they're in it."""
    assert _resolve("someone-elses", invite_id="invite-1") == "resolved"
    with pytest.raises(GraphQLError, match="You are not a member"):
        _resolve("someone-elses", organisation_id="someone-elses")


def test_joining_does_not_exempt_the_rest_of_the_request(lookups):
    """One request can accept an invite and then use the organisation."""
    request = _request()
    _resolve("someone-elses", request=request, invite_id="invite-1")

    with patch.dict(MEMBER_OF, {"someone-elses": MEMBER_OF["blocked"]}):
        with pytest.raises(IPRestrictedError):
            _resolve("someone-elses", request=request)


def test_an_id_that_only_the_mutation_explains_is_checked(lookups):
    """A bare `id` in an input. Its model comes from what the mutation returns."""
    with patch(f"{M}.resolve_via_model", return_value="blocked") as lookup:
        result = phase_schema.execute(
            """mutation {
              updateNetworkAccessPolicy(policyInputs: [{ id: "policy-1" }]) {
                networkAccessPolicy { id }
              }
            }""",
            context_value=_request(),
            middleware=[IPWhitelistMiddleware()],
        )

    assert "not allowed to access blocked name" in result.errors[0].message
    lookup.assert_called_once_with("NetworkAccessPolicy", "policy-1", ANY)


def test_each_organisation_is_looked_up_once_per_request(lookups):
    request = _request()
    for _ in range(3):
        _resolve("allowed", "no-policies", request=request)

    assert lookups.orgs.get.call_count == 2


@pytest.mark.parametrize(
    "org_id, sso_org, refused",
    [("allowed", None, False), ("allowed", "org", True), ("blocked", None, True)],
    ids=["neither", "requires SSO", "refuses the address"],
)
def test_org_refuses_session(lookups, org_id, sso_org, refused):
    with patch.object(
        OrgSSOEnforcementMiddleware, "sso_required_by", return_value=sso_org
    ):
        assert org_refuses_session(_request(), org_id) is refused
