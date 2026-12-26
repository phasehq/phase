"""A service account token's device is shown only to members who may read that
service account's tokens. Secret logs and history name the token as an actor,
and members without that permission can list them."""

import json
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from django.test import Client

from api.models import (
    App,
    CustomUser,
    Environment,
    EnvironmentKey,
    OrganisationMember,
    Role,
    Secret,
    SecretEvent,
    ServiceAccount,
    ServiceAccountToken,
)
from api.utils.access import permissions
from tests.webauth_fixtures import DeviceKey, make_device, make_member

LOGS = """
query Logs($appId: ID!) {
  secretLogs(appId: $appId) {
    logs { id serviceAccountToken { id device { id fingerprint } } }
  }
}
"""

HISTORY = """
query History($secretId: ID!) {
  secretHistory(secretId: $secretId) {
    id serviceAccountToken { id device { id fingerprint } }
  }
}
"""

TOKENS = """
query Tokens($orgId: ID!, $id: ID!) {
  serviceAccounts(orgId: $orgId, serviceAccountId: $id) {
    id tokens { id device { id } }
  }
}
"""


@pytest.fixture
def space(db):
    owner = make_member("sa-device")
    organisation = owner.organisation
    developer_role = Role.objects.create(
        organisation=organisation,
        name="Developer",
        is_default=True,
        managed_key="developer",
    )
    developer_user = CustomUser.objects.create_user(
        username="sa-device-developer", email="sa-device-developer@example.com"
    )
    developer = OrganisationMember.objects.create(
        user=developer_user, organisation=organisation, role=developer_role
    )
    app = App.objects.create(
        organisation=organisation,
        name="orders-service",
        identity_key="00" * 32,
        app_token="00" * 32,
        app_seed="00",
        wrapped_key_share="00",
    )
    environment = Environment.objects.create(
        app=app,
        name="Development",
        env_type="dev",
        index=0,
        identity_key="00" * 32,
        wrapped_seed="00",
        wrapped_salt="00",
    )
    for member in (owner.member, developer):
        app.members.add(member)
        EnvironmentKey.objects.create(
            environment=environment,
            user=member,
            identity_key="00" * 32,
            wrapped_seed="00",
            wrapped_salt="00",
        )
    service_account = ServiceAccount.objects.create(
        organisation=organisation, name="deploy bot", role=owner.role
    )
    device = make_device(organisation, DeviceKey(), owner.member)
    tokens = [
        ServiceAccountToken.objects.create(
            service_account=service_account,
            name=f"ci {index}",
            identity_key="bb" * 32,
            token=f"{index:02d}" * 32,
            wrapped_key_share="cc" * 32,
            created_by=owner.member,
            device=device,
        )
        for index in range(2)
    ]
    secret = Secret.objects.create(
        environment=environment,
        path="/",
        key="ph:v1:key",
        key_digest="digest",
        value="ph:v1:value",
        comment="",
    )
    for version, token in enumerate(tokens * 2, start=1):
        SecretEvent.objects.create(
            secret=secret,
            environment=environment,
            path="/",
            key="ph:v1:key",
            key_digest="digest",
            value="ph:v1:value",
            comment="",
            version=version,
            event_type=SecretEvent.UPDATE,
            service_account=service_account,
            service_account_token=token,
        )
    return SimpleNamespace(
        owner=owner.user,
        developer=developer_user,
        organisation=organisation,
        app=app,
        secret=secret,
        service_account=service_account,
        device=device,
    )


def _graphql(user, query, variables):
    client = Client()
    client.force_login(user)
    response = client.post(
        "/graphql/",
        data=json.dumps({"query": query, "variables": variables}),
        content_type="application/json",
    )
    body = response.json()
    assert "errors" not in body, body
    return body["data"]


def _log_tokens(user, space):
    logs = _graphql(user, LOGS, {"appId": str(space.app.id)})["secretLogs"]["logs"]
    return [entry["serviceAccountToken"] for entry in logs]


def _history_tokens(user, space):
    history = _graphql(user, HISTORY, {"secretId": str(space.secret.id)})
    return [event["serviceAccountToken"] for event in history["secretHistory"]]


@pytest.mark.parametrize("listed", [_log_tokens, _history_tokens])
def test_a_member_who_cannot_read_the_tokens_sees_no_device(space, listed):
    tokens = listed(space.developer, space)

    assert len(tokens) == 4
    assert all(token["id"] for token in tokens)
    assert [token["device"] for token in tokens] == [None] * 4


@pytest.mark.parametrize("listed", [_log_tokens, _history_tokens])
def test_a_member_who_can_read_the_tokens_sees_the_device(space, listed):
    tokens = listed(space.owner, space)

    assert len(tokens) == 4
    assert {token["device"]["id"] for token in tokens} == {str(space.device.id)}


def test_the_token_list_still_shows_the_device(space):
    data = _graphql(
        space.owner,
        TOKENS,
        {"orgId": str(space.organisation.id), "id": str(space.service_account.id)},
    )

    tokens = data["serviceAccounts"][0]["tokens"]
    assert [token["device"]["id"] for token in tokens] == [str(space.device.id)] * 2


def test_the_permission_is_checked_once_per_service_account(space):
    with patch.object(
        permissions, "_check_sa_permission", wraps=permissions._check_sa_permission
    ) as check:
        tokens = _log_tokens(space.developer, space)

    assert len(tokens) == 4
    assert check.call_count == 1
