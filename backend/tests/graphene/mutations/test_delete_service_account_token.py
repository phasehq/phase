"""deleteServiceAccountToken deletes a token once, as the REST API does: after
that it is not found, also when the page that asks still lists it."""

import json

import pytest
from django.core.cache import cache
from django.test import Client

from api.models import AuditEvent, ServiceAccount, ServiceAccountToken
from tests.webauth_fixtures import make_member

DELETE_TOKEN = (
    "mutation Delete($tokenId: ID!) {"
    " deleteServiceAccountToken(tokenId: $tokenId) { ok } }"
)


@pytest.fixture(autouse=True)
def _clean_cache():
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def owner(db):
    return make_member("delete-sa-token").member


@pytest.fixture
def token(owner):
    account = ServiceAccount.objects.create(
        organisation=owner.organisation, name="deploy bot", role=owner.role
    )
    token = ServiceAccountToken.objects.create(
        service_account=account,
        name="ci",
        identity_key="bb" * 32,
        token="ci".ljust(64, "0"),
        wrapped_key_share="cc" * 32,
        created_by=owner,
    )
    # Its id as text, which is how the row stores it and the API returns it
    return ServiceAccountToken.objects.get(id=token.id)


def _delete(member, token_id):
    client = Client()
    client.force_login(member.user)
    response = client.post(
        "/graphql/",
        data=json.dumps({"query": DELETE_TOKEN, "variables": {"tokenId": token_id}}),
        content_type="application/json",
    )
    assert response.status_code in (200, 400), response.content
    return response.json()


def _deletions(token):
    return AuditEvent.objects.filter(
        event_type="D", resource_type="sa_token", resource_id=token.id
    ).count()


def _assert_not_found(body):
    assert body["data"]["deleteServiceAccountToken"] is None
    assert [error["message"] for error in body["errors"]] == ["Token not found"]


def test_a_token_is_deleted_once(owner, token):
    body = _delete(owner, token.id)

    assert body == {"data": {"deleteServiceAccountToken": {"ok": True}}}
    token.refresh_from_db()
    deleted_at = token.deleted_at
    assert deleted_at is not None

    _assert_not_found(_delete(owner, token.id))

    # When it was deleted, and the one audit event that says so, stay as they were
    token.refresh_from_db()
    assert token.deleted_at == deleted_at
    assert _deletions(token) == 1


def test_a_token_that_never_existed_is_not_found(owner):
    _assert_not_found(_delete(owner, "00000000-0000-0000-0000-000000000000"))
