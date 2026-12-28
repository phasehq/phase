"""What uses an integration credential: listed for a viewer who may open it, and
otherwise only counted."""

from datetime import timedelta
from types import SimpleNamespace

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from api.models import (
    App,
    CustomUser,
    DynamicSecret,
    Environment,
    EnvironmentKey,
    EnvironmentSync,
    LogStream,
    Organisation,
    OrganisationMember,
    ProviderCredentials,
    Role,
    RotatingSecret,
)
from backend.schema import schema

QUERY = """
query ($orgId: ID!, $purpose: String) {
  savedCredentials(orgId: $orgId, purpose: $purpose) {
    name
    syncCount
    usage {
      items { kind name service options path environment { name app { name } } }
      hiddenCount
    }
  }
}
"""


@pytest.fixture
def org(db, monkeypatch):
    # Saving an environment runs its syncs
    monkeypatch.setattr("api.tasks.syncing.trigger_sync_tasks", lambda sync: None)

    organisation = Organisation.objects.create(name="Usage", identity_key="00" * 32)
    role = Role.objects.create(
        organisation=organisation,
        name="Integrations reader",
        permissions={
            "permissions": {"IntegrationCredentials": ["read"], "LogStreams": ["read"]},
            "app_permissions": {
                "Integrations": ["read"],
                "Secrets": ["read"],
                "RotatingSecrets": ["read"],
            },
        },
    )
    user = CustomUser.objects.create_user(username="usage", email="usage@example.com")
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

    return SimpleNamespace(
        organisation=organisation,
        role=role,
        member=member,
        user=user,
        app=app,
        environment=environment,
        credential=lambda name, **kwargs: ProviderCredentials.objects.create(
            organisation=organisation, name=name, provider="aws", credentials={}, **kwargs
        ),
    )


def _sync(env, credential, **kwargs):
    return EnvironmentSync.objects.create(
        environment=env,
        service="aws_secrets_manager",
        options={"secret_name": "web"},
        authentication=credential,
        **kwargs,
    )


def _dynamic(env, credential, name="deployer"):
    return DynamicSecret.objects.create(
        environment=env,
        name=name,
        path="/ci",
        provider="aws",
        config={},
        key_map=[],
        authentication=credential,
        default_ttl=timedelta(hours=1),
        max_ttl=timedelta(days=1),
    )


def _rotating(env, credential, name="openai key"):
    return RotatingSecret.objects.create(
        environment=env,
        name=name,
        provider="openai",
        authentication=credential,
        rotation_interval=timedelta(days=30),
    )


def _saved(org, purpose=None):
    result = schema.execute(
        QUERY,
        variables={"orgId": str(org.organisation.id), "purpose": purpose},
        context_value=SimpleNamespace(user=org.user, META={}, headers={}),
    )
    assert not result.errors, result.errors
    return {item["name"]: item for item in result.data["savedCredentials"]}


def test_lists_everything_that_uses_a_credential(org):
    org.member.role = Role.objects.create(
        organisation=org.organisation, name="Owner", is_default=True, managed_key="owner"
    )
    org.member.save()
    credential = org.credential("Production")
    production, staging = org.environment("Production", 1), org.environment("Staging", 0)
    _sync(production, credential, path="/backend")
    _dynamic(production, credential)
    _rotating(staging, credential)
    LogStream.objects.create(
        organisation=org.organisation,
        name="Audit",
        provider="datadog",
        authentication=credential,
    )
    org.credential("Spare")

    saved = _saved(org)

    usage = saved["Production"]["usage"]
    assert usage["hiddenCount"] == 0
    # What isn't in an app first, then by app and in the order of its environments
    assert [
        (
            item["kind"],
            item["name"],
            item["service"],
            item["path"],
            (item["environment"] or {}).get("name"),
        )
        for item in usage["items"]
    ] == [
        ("log_stream", "Audit", "datadog", None, None),
        ("rotating_secret", "openai key", "openai", "/", "Staging"),
        ("sync", "AWS Secrets Manager", "aws_secrets_manager", "/backend", "Production"),
        ("dynamic_secret", "deployer", "aws", "/ci", "Production"),
    ]
    assert usage["items"][2]["options"] == '{"secret_name": "web"}'
    assert usage["items"][2]["environment"]["app"]["name"] == "storefront"
    # Each stops working if the credential is deleted
    assert saved["Production"]["syncCount"] == 4
    assert saved["Spare"]["usage"] == {"items": [], "hiddenCount": 0}
    assert saved["Spare"]["syncCount"] == 0


def test_only_counts_what_the_viewer_cant_open(org):
    credential = org.credential("Production")
    _dynamic(org.environment("Production", 0, accessible=False), credential)
    leaving = org.environment("Leaving", 1)
    _sync(leaving, credential)
    Environment.objects.filter(id=leaving.id).update(deleted_at=timezone.now())
    deleted = _sync(org.environment("Staging", 2), credential)
    EnvironmentSync.objects.filter(id=deleted.id).update(deleted_at=timezone.now())

    saved = _saved(org)["Production"]
    assert saved["usage"] == {"items": [], "hiddenCount": 2}
    assert saved["syncCount"] == 2


@pytest.mark.parametrize(
    ("resource", "hidden"),
    [
        ("Integrations", "sync"),
        ("Secrets", "dynamic_secret"),
        ("RotatingSecrets", "rotating_secret"),
    ],
)
def test_each_kind_takes_its_own_permission(org, resource, hidden):
    credential = org.credential("Production")
    env = org.environment("Production", 0)
    _sync(env, credential)
    _dynamic(env, credential)
    _rotating(env, credential)
    # Only for an Owner or Admin: it carries the whole organisation's activity
    LogStream.objects.create(
        organisation=org.organisation,
        name="Audit",
        provider="datadog",
        authentication=credential,
    )
    org.role.permissions["app_permissions"][resource] = []
    org.role.save()

    usage = _saved(org)["Production"]["usage"]
    kinds = {item["kind"] for item in usage["items"]}
    assert kinds == {"sync", "dynamic_secret", "rotating_secret"} - {hidden}
    assert usage["hiddenCount"] == 2


def test_an_agent_connections_credential_has_none(org):
    # agentUse says who uses these
    org.role.permissions["permissions"]["AgentConnections"] = ["read"]
    org.role.save()
    org.credential("Agents", purpose=ProviderCredentials.CONNECTION)

    saved = _saved(org, purpose="connection")
    assert saved["Agents"]["usage"] is None


def test_looks_everything_up_once(org):
    env = org.environment("Production", 0)

    def queries(count):
        for index in range(count):
            _sync(env, org.credential(f"credential-{index}-{count}"))
        with CaptureQueriesContext(connection) as captured:
            _saved(org)
        return len(captured)

    assert queries(1) == queries(5)
