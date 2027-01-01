"""What the REST API answers a write to secrets with: the secrets as they now
are, but not what they hold if the caller may write them and not read them."""

from secrets import token_hex

import pytest
from rest_framework.test import APIClient

from api.models import (
    EnvironmentKey,
    PersonalSecret,
    ServiceAccount,
    ServiceAccountToken,
    UserToken,
)
from tests.api.agents.app_secrets import (
    lab,  # noqa: F401
    member,
    put_secret,
    secrets_url,
)

WRITES, READS = ["create", "update"], ["create", "read", "update"]
STORED, NOTE = "stored-password", "rotated by hand"


def _keys():
    return {
        "name": "ci",
        "identity_key": "00" * 32,
        "token": token_hex(32),
        "wrapped_key_share": "00",
    }


def _member_token(space, permissions):
    person = member(
        space,
        "ci",
        app=space.app,
        environments=[space.dev],
        secrets=permissions,
    )
    return f"User {UserToken.objects.create(user=person, **_keys()).token}"


def _service_account_token(space, permissions):
    account = ServiceAccount.objects.create(
        organisation=space.organisation,
        name="deploy bot",
        role=member(space, "deploy bot", secrets=permissions).role,
    )
    space.app.service_accounts.add(account)
    EnvironmentKey.objects.create(
        environment=space.dev,
        service_account=account,
        identity_key="00" * 32,
        wrapped_seed="00",
        wrapped_salt="00",
    )
    token = ServiceAccountToken.objects.create(
        service_account=account, created_by=space.approver, **_keys()
    )
    return f"ServiceAccount {token.token}"


TOKENS = [_member_token, _service_account_token]


@pytest.fixture
def stored(lab):
    return put_secret(lab.dev, "DB_PASSWORD", STORED, comment=NOTE)


def _client(token):
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {token}")
    return client


def _written(response):
    assert response.status_code == 200, response.content
    (row,) = response.json()
    return row


@pytest.mark.parametrize("token", TOKENS)
def test_a_role_that_only_writes_gets_no_contents(lab, stored, token):
    client, url = _client(token(lab, WRITES)), secrets_url(lab.app, "Development")
    assert client.get(url).status_code == 403

    # One that names a secret and changes nothing, and one that refers to it
    updated = client.put(url, {"secrets": [{"id": str(stored.id)}]}, format="json")
    created = client.post(
        url,
        {"secrets": [{"key": "COPY", "value": "${DB_PASSWORD}", "comment": NOTE}]},
        format="json",
    )

    for response, key in ((updated, "DB_PASSWORD"), (created, "COPY")):
        row = _written(response)
        assert (row["key"], row["path"]) == (key, "/")
        assert row["id"] and row["version"]
        assert (row["value"], row["comment"], row["override"]) == ("", "", None)
        assert STORED not in response.content.decode()


def test_the_references_in_an_override_are_contents_too(lab, stored):
    client = _client(_member_token(lab, WRITES))
    override = {"value": "${DB_PASSWORD}", "isActive": True}

    response = client.post(
        secrets_url(lab.app, "Development"),
        {"secrets": [{"key": "MINE", "value": "shared", "override": override}]},
        format="json",
    )

    assert _written(response)["override"] is None
    assert STORED not in response.content.decode()
    assert PersonalSecret.objects.filter(secret__environment=lab.dev).count() == 1


@pytest.mark.parametrize("token", TOKENS)
def test_a_role_that_reads_gets_the_secret_as_before(lab, stored, token):
    client, url = _client(token(lab, READS)), secrets_url(lab.app, "Development")

    row = _written(
        client.put(url, {"secrets": [{"id": str(stored.id)}]}, format="json")
    )
    assert (row["key"], row["value"], row["comment"]) == ("DB_PASSWORD", STORED, NOTE)

    row = _written(
        client.post(
            url,
            {"secrets": [{"key": "COPY", "value": "${DB_PASSWORD}"}]},
            format="json",
        )
    )
    assert row["value"] == STORED
