"""deleteUserToken, through the GraphQL endpoint with a signed-in user and real
rows. A token can be deleted once: after that it is not found, also when the
page that asks still lists it."""

import json

import pytest
from django.core.cache import cache
from django.test import Client

from api.models import AuditEvent, CustomUser, OrganisationMember, Role, UserToken
from tests.webauth_fixtures import make_member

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
    return make_member("delete-token")


@pytest.fixture
def admin(owner):
    """A second member of the owner's organisation, whose tokens are deleted."""
    role = Role.objects.create(
        organisation=owner.organisation,
        name="Admin",
        is_default=True,
        managed_key="admin",
    )
    user = CustomUser.objects.create_user(
        username="delete-token-admin", email="delete-token-admin@example.com"
    )
    return OrganisationMember.objects.create(
        user=user, organisation=owner.organisation, role=role
    )


@pytest.fixture
def browser(owner):
    client = Client()
    client.force_login(owner.user)
    return client


def _token(member, name):
    token = UserToken.objects.create(
        user=member,
        name=name,
        identity_key="bb" * 32,
        token=name.ljust(64, "0"),
        wrapped_key_share="cc" * 32,
    )
    # Its id as text, which is how the row stores it and the API returns it
    return UserToken.objects.get(id=token.id)


def _graphql(client, query, variables):
    response = client.post(
        "/graphql/",
        data=json.dumps({"query": query, "variables": variables}),
        content_type="application/json",
    )
    assert response.status_code in (200, 400), response.content
    return response.json()


def _delete(browser, token_id):
    return _graphql(browser, DELETE_TOKEN, {"tokenId": token_id})


def _listed(browser, member):
    body = _graphql(
        browser,
        MEMBER_TOKENS,
        {"organisationId": str(member.organisation_id), "id": str(member.id)},
    )
    (found,) = body["data"]["organisationMembers"]
    return {token["id"] for token in found["tokens"]}


def _deletions(token):
    return AuditEvent.objects.filter(
        event_type="D", resource_type="pat", resource_id=token.id
    ).count()


def _refused(body):
    assert body["data"]["deleteUserToken"] is None
    assert [error["message"] for error in body["errors"]] == ["Token not found"]


def test_an_owner_deletes_another_members_tokens_one_by_one(browser, admin):
    first, second = _token(admin, "first"), _token(admin, "second")
    assert _listed(browser, admin) == {first.id, second.id}

    assert _delete(browser, first.id) == {"data": {"deleteUserToken": {"ok": True}}}
    assert _listed(browser, admin) == {second.id}

    assert _delete(browser, second.id) == {"data": {"deleteUserToken": {"ok": True}}}
    assert _listed(browser, admin) == set()
    assert (_deletions(first), _deletions(second)) == (1, 1)


def test_a_deleted_token_cannot_be_deleted_again(browser, admin):
    token = _token(admin, "laptop")
    _delete(browser, token.id)
    token.refresh_from_db()
    deleted_at = token.deleted_at
    assert deleted_at is not None

    _refused(_delete(browser, token.id))

    # When it was deleted, and the one audit event that says so, stay as they were
    token.refresh_from_db()
    assert token.deleted_at == deleted_at
    assert _deletions(token) == 1


def test_a_token_that_never_existed_is_not_found(browser):
    _refused(_delete(browser, "00000000-0000-0000-0000-000000000000"))
