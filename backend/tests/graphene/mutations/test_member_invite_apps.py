"""An invite can't include apps: someone gets access to an app after they join,
once they have keys. Joining gives access to none, whatever the invite says.
"""

from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from graphql import GraphQLError

from backend.graphene.mutations.organisation import (
    BulkInviteOrganisationMembersMutation,
    CreateOrganisationMemberMutation,
)

M = "backend.graphene.mutations.organisation"


@pytest.fixture
def mocks():
    with ExitStack() as stack:
        m = SimpleNamespace()
        for name in (
            "Organisation",
            "OrganisationMember",
            "OrganisationMemberInvite",
            "Role",
            "log_audit_event",
            "send_invite_email_job",
            "send_user_joined_email",
            "send_welcome_email",
            "get_member_display_name",
            "user_is_org_member",
        ):
            setattr(m, name, stack.enter_context(patch(f"{M}.{name}")))
        for name, value in (
            ("can_add_account", True),
            ("user_has_permission", True),
            ("role_has_global_access", False),
            ("role_has_permission", False),
            ("role_assignment_error", None),
            ("get_actor_info_from_graphql", ("user", "member-1", {})),
            ("get_resolver_request_meta", ("127.0.0.1", "pytest")),
        ):
            stack.enter_context(patch(f"{M}.{name}", return_value=value))
        role = MagicMock()
        m.Role.objects.filter.return_value = [role]
        m.Role.objects.get.return_value = role
        yield m


def _info():
    info = MagicMock()
    info.context.user.email = "new@example.com"
    return info


def _invite(apps, email="new@example.com"):
    return SimpleNamespace(email=email, apps=apps, role_id="role-1")


def _bulk_invite(mocks, *invites):
    mocks.user_is_org_member.return_value = True
    mocks.OrganisationMember.objects.filter.return_value.exists.return_value = False
    existing = mocks.OrganisationMemberInvite.objects.filter.return_value
    existing.exists.return_value = False
    return BulkInviteOrganisationMembersMutation.mutate(
        None, _info(), org_id="org-1", invites=list(invites)
    ).invites


def test_an_invite_cannot_include_apps(mocks):
    # The valid invite comes first: a refused one must not leave it half-applied
    with pytest.raises(GraphQLError, match="An invite can't include apps"):
        _bulk_invite(mocks, _invite([], "first@example.com"), _invite(["app-1"]))

    mocks.OrganisationMemberInvite.objects.create.assert_not_called()
    mocks.send_invite_email_job.assert_not_called()


@pytest.mark.parametrize("apps", [[], None], ids=["as the Console sends", "left out"])
def test_an_invite_without_apps_is_sent(mocks, apps):
    invites = _bulk_invite(mocks, _invite(apps))

    assert invites == [mocks.OrganisationMemberInvite.objects.create.return_value]
    mocks.send_invite_email_job.assert_called_once_with(invites[0])


def test_joining_gives_access_to_no_apps(mocks):
    """Also with an older invite that names some."""
    mocks.user_is_org_member.return_value = False
    invite = MagicMock(
        organisation_id="org-1",
        invitee_email="new@example.com",
        invited_by_service_account=None,
    )
    invites = mocks.OrganisationMemberInvite.objects
    invites.filter.return_value.exists.return_value = True
    invites.get.return_value = invite

    CreateOrganisationMemberMutation.mutate(
        None,
        _info(),
        org_id="org-1",
        identity_key="key",
        wrapped_keyring="keyring",
        wrapped_recovery="recovery",
        invite_id="invite-1",
    )

    member = mocks.OrganisationMember.objects.create.return_value
    assert member.apps.mock_calls == []
    assert "apps" not in mocks.OrganisationMember.objects.create.call_args.kwargs
    assert invite.valid is False
