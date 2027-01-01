"""deleteUserToken, through the GraphQL endpoint with signed-in users and real
rows. Members can delete their own personal access tokens. Anyone else's needs
MemberPersonalAccessTokens:delete in the token's organisation, which only Owners
and Admins have by default. A token can be deleted once: after that it is not
found, also when the page that asks still lists it."""

import json
from unittest.mock import patch

import pytest
from django.core.cache import cache
from django.test import Client
from django.utils import timezone

from api.models import AuditEvent, CustomUser, OrganisationMember, Role, UserToken
from api.utils.access.permissions import role_has_permission
from api.utils.access.roles import MANAGED_ROLE_NAMES
from tests.webauth_fixtures import make_member

DENIED = "You don't have permission to perform this action"
NOT_FOUND = "Token not found"

DELETE_TOKEN = (
    "mutation Delete($tokenId: ID!) { deleteUserToken(tokenId: $tokenId) { ok } }"
)

# What the member's page lists
MEMBER_TOKENS = (
    "query Member($organisationId: ID!, $id: ID) { organisationMembers("
    "organisationId: $organisationId, memberId: $id) { id tokens { id } } }"
)


@pytest.fixture(autouse=True)
def _clean_cache():
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def owner(db):
    return make_member("delete-token").member


def _member(organisation, name, **role):
    """A member of the organisation, with a role of that name."""
    user = CustomUser.objects.create_user(
        username=f"delete-token-{name}", email=f"delete-token-{name}@example.com"
    )
    return OrganisationMember.objects.create(
        user=user,
        organisation=organisation,
        role=Role.objects.create(organisation=organisation, name=name, **role),
    )


@pytest.fixture
def admin(owner):
    return _member(owner.organisation, "Admin", is_default=True, managed_key="admin")


@pytest.fixture
def developer(owner):
    return _member(
        owner.organisation, "Developer", is_default=True, managed_key="developer"
    )


def _token(member, name="laptop"):
    token = UserToken.objects.create(
        user=member,
        name=name,
        identity_key="bb" * 32,
        token=name.ljust(64, "0"),
        wrapped_key_share="cc" * 32,
    )
    # Its id as text, which is how the row stores it and the API returns it
    return UserToken.objects.get(id=token.id)


def _graphql(member, query, variables):
    """What the member gets, signed in."""
    client = Client()
    client.force_login(member.user)
    response = client.post(
        "/graphql/",
        data=json.dumps({"query": query, "variables": variables}),
        content_type="application/json",
    )
    assert response.status_code in (200, 400), response.content
    return response.json()


def _delete(member, token_id):
    return _graphql(member, DELETE_TOKEN, {"tokenId": token_id})


def _listed(viewer, member):
    body = _graphql(
        viewer,
        MEMBER_TOKENS,
        {"organisationId": str(member.organisation_id), "id": str(member.id)},
    )
    (found,) = body["data"]["organisationMembers"]
    return {token["id"] for token in found["tokens"]}


def _deletions(token):
    return AuditEvent.objects.filter(
        event_type="D", resource_type="pat", resource_id=token.id
    ).count()


def _assert_deleted(body, token):
    assert body == {"data": {"deleteUserToken": {"ok": True}}}
    token.refresh_from_db()
    assert token.deleted_at is not None
    assert _deletions(token) == 1


def _assert_refused(body, message):
    assert body["data"]["deleteUserToken"] is None
    assert [error["message"] for error in body["errors"]] == [message]


def _assert_untouched(token):
    token.refresh_from_db()
    assert token.deleted_at is None
    assert _deletions(token) == 0


def test_an_owner_deletes_another_members_tokens_one_by_one(owner, admin):
    first, second = _token(admin, "first"), _token(admin, "second")
    assert _listed(owner, admin) == {first.id, second.id}

    _assert_deleted(_delete(owner, first.id), first)
    assert _listed(owner, admin) == {second.id}

    _assert_deleted(_delete(owner, second.id), second)
    assert _listed(owner, admin) == set()


def test_a_member_deletes_their_own_token_without_the_permission(developer):
    token = _token(developer)

    _assert_deleted(_delete(developer, token.id), token)


def test_a_member_cannot_delete_someone_elses_token(owner, developer):
    token = _token(owner)

    _assert_refused(_delete(developer, token.id), DENIED)

    _assert_untouched(token)


def test_the_permission_allows_deleting_someone_elses_token(owner):
    token = _token(owner)
    reviewer = _member(
        owner.organisation,
        "Token reviewer",
        permissions={"permissions": {"MemberPersonalAccessTokens": ["delete"]}},
    )

    _assert_deleted(_delete(reviewer, token.id), token)


def test_only_current_members_of_the_tokens_organisation_can_delete_it(developer):
    """Neither another organisation's Owner nor the token's owner once removed."""
    token = _token(developer)
    outsider = make_member("delete-token-elsewhere").member
    developer.deleted_at = timezone.now()
    developer.save()

    for user in (outsider, developer):
        _assert_refused(_delete(user, token.id), DENIED)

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


def test_a_deleted_token_cannot_be_deleted_again(owner, admin):
    token = _token(admin)
    _assert_deleted(_delete(owner, token.id), token)
    deleted_at = token.deleted_at

    _assert_refused(_delete(owner, token.id), NOT_FOUND)

    # When it was deleted, and the one audit event that says so, stay as they were
    token.refresh_from_db()
    assert token.deleted_at == deleted_at
    assert _deletions(token) == 1


def test_of_two_deletes_at_the_same_moment_one_finds_it_gone(owner, admin):
    token, first = _token(admin), timezone.now()
    lookup = UserToken.objects.get

    def other_delete_finishes_now(**kwargs):
        found = lookup(**kwargs)
        UserToken.objects.filter(id=found.id).update(deleted_at=first)
        return found

    with patch.object(UserToken.objects, "get", side_effect=other_delete_finishes_now):
        _assert_refused(_delete(owner, token.id), NOT_FOUND)

    # The other delete's time stays, and this one writes no audit event
    token.refresh_from_db()
    assert token.deleted_at == first
    assert _deletions(token) == 0


def test_a_token_that_never_existed_is_not_found(owner):
    _assert_refused(_delete(owner, "00000000-0000-0000-0000-000000000000"), NOT_FOUND)
