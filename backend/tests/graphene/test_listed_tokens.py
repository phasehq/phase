"""Owners and Admins can list a member's personal access tokens, to keep track
of them and revoke them. The list says which tokens exist, not their values.
"""

from types import SimpleNamespace
from unittest.mock import patch

from api.models import CustomUser, Organisation, OrganisationMember, Role, UserToken
from api.utils.access.permissions import role_has_permission
from api.utils.access.roles import MANAGED_ROLE_NAMES
from backend.schema import schema

ORG = Organisation(id="org")
ME, PEER = (CustomUser(userId=f"user-{name}") for name in ("me", "peer"))
LISTED = [{"id": "token-1", "name": "CI"}]


def test_a_listed_token_has_no_value():
    # A new field here must not say anything that the REST API accepts
    assert set(schema.graphql_schema.type_map["UserTokenType"].fields) == {
        "id",
        "name",
        "identityKey",
        "wrappedKeyShare",
        "createdAt",
        "updatedAt",
        "expiresAt",
        "createdBy",
        "device",
    }


def _list_tokens(owner, has_permission, fields="id name"):
    """What ME gets for the tokens of `owner`, as on the member page."""
    member = OrganisationMember(id="m-1", user=owner, organisation=ORG)
    token = UserToken(
        id="token-1",
        name="CI",
        user=member,
        token="secret-value",
        wrapped_key_share="key-share",
    )
    field = schema.graphql_schema.query_type.fields["organisationMembers"]
    with patch.object(field, "resolve", return_value=[member]), patch(
        "backend.graphene.types.user_has_permission", return_value=has_permission
    ) as permission, patch("backend.graphene.types.UserToken.objects") as tokens:
        rows = tokens.filter.return_value.select_related.return_value
        rows.order_by.return_value = [token]
        result = schema.execute(
            '{ organisationMembers(organisationId: "org") { tokens { %s } } }' % fields,
            context_value=SimpleNamespace(user=ME),
        )
    assert result.errors is None
    permission.assert_called_with(ME, "read", "MemberPersonalAccessTokens", ORG)
    listed = result.data["organisationMembers"][0]["tokens"]
    if listed:
        tokens.filter.assert_called_once_with(user=member, deleted_at=None)
    return listed


def test_who_can_list_a_members_tokens():
    assert _list_tokens(PEER, has_permission=True) == LISTED
    assert _list_tokens(PEER, has_permission=False) == []
    assert _list_tokens(ME, has_permission=False) == LISTED


def test_only_its_owner_gets_a_tokens_key_share():
    for owner, share in ((ME, "key-share"), (PEER, "")):
        listed = _list_tokens(owner, has_permission=True, fields="wrappedKeyShare")
        assert listed == [{"wrappedKeyShare": share}]


def test_which_default_roles_have_the_permissions():
    for action in ("read", "delete"):
        allowed = {
            name
            for key, name in MANAGED_ROLE_NAMES.items()
            if role_has_permission(
                Role(name=name, is_default=True, managed_key=key),
                action,
                "MemberPersonalAccessTokens",
            )
        }
        assert allowed == {"Owner", "Admin"}
