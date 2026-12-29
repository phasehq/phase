"""An app's and an organisation's lists of syncs and dynamic secrets: only what is
in environments the member holds a key for, and syncs in an order that keeps."""

from datetime import timedelta
from types import SimpleNamespace

import pytest
from django.utils import timezone

from api.models import (
    App,
    CustomUser,
    DynamicSecret,
    Environment,
    EnvironmentKey,
    EnvironmentSync,
    Organisation,
    OrganisationMember,
    Role,
)
from backend.schema import schema

QUERY = """
query ($orgId: ID, $appId: ID) {
  syncs(orgId: $orgId, appId: $appId) { id }
  dynamicSecrets(orgId: $orgId, appId: $appId) { id }
}
"""


@pytest.fixture
def org(db, monkeypatch):
    # Saving an environment runs its syncs
    monkeypatch.setattr("api.models.trigger_sync_tasks", lambda sync: None)

    organisation = Organisation.objects.create(name="Lists", identity_key="00" * 32)
    role = Role.objects.create(
        organisation=organisation,
        name="Reader",
        permissions={
            "permissions": {},
            "app_permissions": {"Integrations": ["read"], "Secrets": ["read"]},
        },
    )
    user = CustomUser.objects.create_user(username="lists", email="lists@example.com")
    member = OrganisationMember.objects.create(
        organisation=organisation, user=user, role=role
    )
    app = App.objects.create(
        organisation=organisation, name="storefront", identity_key="00" * 32
    )
    app.members.add(member)

    def environment(name, index, accessible=True):
        env = Environment.objects.create(
            app=app, name=name, index=index, env_type="custom", identity_key="00" * 32
        )
        if accessible:
            EnvironmentKey.objects.create(
                environment=env, user=member, identity_key="00" * 32
            )
        return env

    def listed(**variables):
        result = schema.execute(
            QUERY,
            variables=variables,
            context_value=SimpleNamespace(user=user, META={}, headers={}),
        )
        assert not result.errors, result.errors
        return {
            field: [item["id"] for item in items]
            for field, items in result.data.items()
        }

    return SimpleNamespace(
        organisation=organisation, app=app, environment=environment, listed=listed
    )


def _sync(env, name):
    return EnvironmentSync.objects.create(
        environment=env, service="aws_secrets_manager", options={"secret_name": name}
    )


def _dynamic(env, name):
    return DynamicSecret.objects.create(
        environment=env,
        name=name,
        path="/",
        provider="aws",
        config={},
        key_map=[],
        default_ttl=timedelta(hours=1),
        max_ttl=timedelta(days=1),
    )


@pytest.mark.parametrize("scope", ["org", "app"])
def test_lists_only_what_is_in_environments_the_member_holds_a_key_for(org, scope):
    staging = org.environment("Staging", 0)
    production = org.environment("Production", 1, accessible=False)
    sync, dynamic = _sync(staging, "web"), _dynamic(staging, "deployer")
    _sync(production, "web")
    _dynamic(production, "deployer")

    variables = (
        {"orgId": str(org.organisation.id)}
        if scope == "org"
        else {"appId": str(org.app.id)}
    )

    assert org.listed(**variables) == {
        "syncs": [str(sync.id)],
        "dynamicSecrets": [str(dynamic.id)],
    }


@pytest.mark.parametrize("scope", ["org", "app"])
def test_lists_syncs_oldest_first_whatever_order_their_rows_are_in(org, scope):
    """A run rewrites a sync's row, which moves it in a list that has no order."""
    staging = org.environment("Staging", 0)
    newest, oldest, middle = (_sync(staging, name) for name in ("a", "b", "c"))
    now = timezone.now()
    for sync, age in ((newest, 0), (oldest, 2), (middle, 1)):
        EnvironmentSync.objects.filter(id=sync.id).update(
            created_at=now - timedelta(hours=age)
        )
    variables = (
        {"orgId": str(org.organisation.id)}
        if scope == "org"
        else {"appId": str(org.app.id)}
    )

    assert org.listed(**variables)["syncs"] == [
        str(sync.id) for sync in (oldest, middle, newest)
    ]
