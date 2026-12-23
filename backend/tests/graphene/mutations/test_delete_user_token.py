"""deleteUserToken: members can delete their own personal access tokens. Anyone
else's needs MemberPersonalAccessTokens:delete in the token's organisation,
which only Owners and Admins have by default.
"""

from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import ANY, MagicMock, patch

import pytest
from graphql import GraphQLError

from api.models import Role
from api.utils.access.permissions import role_has_permission
from api.utils.access.roles import MANAGED_ROLE_NAMES
from backend.graphene.mutations.environment import DeleteUserTokenMutation

M = "backend.graphene.mutations.environment"
DENIED = "You don't have permission to perform this action"
OWNER_OF_TOKEN, SOMEONE_ELSE = "user-token-owner", "user-other"


@pytest.fixture
def token():
    """A token of OWNER_OF_TOKEN, a member of org-1."""
    org = SimpleNamespace(id="org-1")
    member = SimpleNamespace(id="member-1", user_id=OWNER_OF_TOKEN, organisation=org)
    token = MagicMock(id="token-1", user=member, deleted_at=None)
    token.name = "ci"
    with ExitStack() as stack:
        for name, value in (
            ("get_actor_info_from_graphql", ("user", "member-1", {})),
            ("get_resolver_request_meta", ("127.0.0.1", "pytest")),
        ):
            stack.enter_context(patch(f"{M}.{name}", return_value=value))
        objects = stack.enter_context(patch(f"{M}.UserToken")).objects
        objects.get.return_value = token
        token.audit = stack.enter_context(patch(f"{M}.log_audit_event"))
        yield token


def _delete(user_id, is_member=True, has_permission=False):
    """Returns the permission check's mock, to see what was asked."""
    info = MagicMock()
    info.context.user.userId = user_id
    with patch(f"{M}.user_is_org_member", return_value=is_member) as member, patch(
        f"{M}.user_has_permission", return_value=has_permission
    ) as permission:
        assert DeleteUserTokenMutation.mutate(None, info, token_id="token-1").ok
    member.assert_called_once_with(user_id, "org-1")
    return permission


def _assert_untouched(token):
    assert token.deleted_at is None
    token.save.assert_not_called()
    token.audit.assert_not_called()


def test_a_member_deletes_their_own_token_without_the_permission(token):
    _delete(OWNER_OF_TOKEN, has_permission=False)

    assert token.deleted_at is not None
    token.save.assert_called_once()
    token.audit.assert_called_once()


def test_a_member_cannot_delete_someone_elses_token(token):
    with pytest.raises(GraphQLError, match=DENIED):
        _delete(SOMEONE_ELSE, has_permission=False)

    _assert_untouched(token)


def test_the_permission_allows_deleting_someone_elses_token(token):
    permission = _delete(SOMEONE_ELSE, has_permission=True)

    permission.assert_called_once_with(
        ANY, "delete", "MemberPersonalAccessTokens", token.user.organisation
    )
    # The caller's permission, not that of the token's owner
    assert permission.call_args.args[0].userId == SOMEONE_ELSE
    assert token.deleted_at is not None
    token.audit.assert_called_once()


def test_only_current_members_of_the_tokens_organisation_can_delete_it(token):
    """Neither another organisation's admin nor the token's owner once removed."""
    for user_id in (SOMEONE_ELSE, OWNER_OF_TOKEN):
        with pytest.raises(GraphQLError, match=DENIED):
            _delete(user_id, is_member=False, has_permission=False)

    _assert_untouched(token)


def test_which_default_roles_can_delete_other_members_tokens():
    allowed = {
        name
        for key, name in MANAGED_ROLE_NAMES.items()
        if role_has_permission(
            Role(name=name, is_default=True, managed_key=key),
            "delete",
            "MemberPersonalAccessTokens",
        )
    }

    assert allowed == {"Owner", "Admin"}
