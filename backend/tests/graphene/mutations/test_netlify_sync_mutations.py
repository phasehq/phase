from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from graphql import GraphQLError

from backend.graphene.mutations import syncing as mutations

pytestmark = pytest.mark.usefixtures("no_reference_checks")


def _make_info():
    info = MagicMock()
    info.context.user.userId = "actor-1"
    return info


def _patch_create(
    monkeypatch,
    *,
    provider="netlify",
    credential_org=None,
    existing=(),
    env_access=True,
    permission=True,
    can_read_credentials=True,
):
    org = MagicMock(id="org-1")
    env = MagicMock(id="env-1")
    env.app.id = "app-1"
    env.app.organisation = org
    env.app.sse_enabled = True
    env_model = MagicMock()
    env_model.objects.get.return_value = env
    monkeypatch.setattr(mutations, "Environment", env_model)

    credential = MagicMock(id="cred-1", organisation=credential_org or org, provider=provider)
    creds_model = MagicMock()
    creds_model.integrations.get.return_value = credential
    monkeypatch.setattr(mutations, "ProviderCredentials", creds_model)

    sync_model = MagicMock()
    sync_model.objects.filter.return_value = [SimpleNamespace(options=o) for o in existing]
    monkeypatch.setattr(mutations, "EnvironmentSync", sync_model)

    monkeypatch.setattr(mutations, "user_can_access_app", MagicMock(return_value=True))
    monkeypatch.setattr(
        mutations, "user_can_access_environment", MagicMock(return_value=env_access)
    )
    monkeypatch.setattr(
        mutations,
        "user_has_permission",
        MagicMock(
            side_effect=lambda user, action, resource, *a, **k: can_read_credentials
            if resource == "IntegrationCredentials"
            else permission
        ),
    )
    site = MagicMock(
        return_value={"id": "0f9e-site", "name": "my-site", "account_id": "5f1c0a", "account_name": "My team"}
    )
    monkeypatch.setattr(mutations, "get_netlify_site", site)
    trigger = MagicMock()
    monkeypatch.setattr(mutations, "trigger_sync_tasks", trigger)
    return SimpleNamespace(env_model=env_model, sync_model=sync_model, trigger=trigger, site=site)


def _create(**overrides):
    kwargs = {
        "env_id": "env-1",
        "path": "/",
        "credential_id": "cred-1",
        "site_id": "0f9e-site",
        "context": "production",
    }
    kwargs.update(overrides)
    return mutations.CreateNetlifySync.mutate(None, _make_info(), **kwargs)


def test_create_a_sync(monkeypatch):
    mocks = _patch_create(monkeypatch)

    _create(context="branch", branch="staging", secret=True)

    mocks.site.assert_called_once_with("cred-1", "0f9e-site")
    create_kwargs = mocks.sync_model.objects.create.call_args.kwargs
    assert create_kwargs["service"] == "netlify"
    assert create_kwargs["options"] == {
        "account": {"id": "5f1c0a", "name": "My team"},
        "site": {"id": "0f9e-site", "name": "my-site"},
        "context": "branch",
        "branch": "staging",
        "secret": True,
    }
    mocks.trigger.assert_called_once()


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"site_id": "../sites"}, "Choose a Netlify team and site"),
        ({"context": "staging"}, "Choose a Netlify deploy context"),
        ({"context": "branch"}, "name of the branch"),
        ({"context": "dev", "secret": True}, "can't keep secret values"),
    ],
)
def test_invalid_input_is_rejected_before_any_lookup(monkeypatch, overrides, message):
    mocks = _patch_create(monkeypatch)

    with pytest.raises(GraphQLError, match=message):
        _create(**overrides)

    mocks.env_model.objects.get.assert_not_called()


@pytest.mark.parametrize(
    ("provider", "credential_org", "message"),
    [
        ("vercel", None, "can't be used with Netlify"),
        ("netlify", MagicMock(id="org-2"), "does not belong"),
    ],
)
def test_unusable_credentials_are_rejected(monkeypatch, provider, credential_org, message):
    mocks = _patch_create(monkeypatch, provider=provider, credential_org=credential_org)

    with pytest.raises(GraphQLError, match=message):
        _create()

    mocks.sync_model.objects.create.assert_not_called()


@pytest.mark.parametrize(
    ("existing_context", "context", "refused"),
    [
        ("production", "production", True),
        ("all", "production", True),
        ("production", "all", True),
        ("production", "deploy-preview", False),
        ("branch:staging", "branch:staging", True),
        ("branch:staging", "branch:main", False),
    ],
)
def test_one_sync_per_site_context(monkeypatch, existing_context, context, refused):
    existing_context, _, existing_branch = existing_context.partition(":")
    context, _, branch = context.partition(":")
    existing = [{"site": {"id": "0f9e-site"}, "context": existing_context}]
    if existing_branch:
        existing[0]["branch"] = existing_branch
    mocks = _patch_create(monkeypatch, existing=existing)

    if refused:
        with pytest.raises(GraphQLError, match="already writes to this Netlify site"):
            _create(context=context, branch=branch or None)
        mocks.sync_model.objects.create.assert_not_called()
    else:
        _create(context=context, branch=branch or None)
        mocks.sync_model.objects.create.assert_called_once()


def test_create_requires_reading_the_credentials(monkeypatch):
    mocks = _patch_create(monkeypatch, can_read_credentials=False)

    with pytest.raises(GraphQLError, match="permission to access these credentials"):
        _create()

    mocks.site.assert_not_called()
    mocks.sync_model.objects.create.assert_not_called()


def test_a_site_netlify_cant_find_is_refused(monkeypatch):
    mocks = _patch_create(monkeypatch)
    mocks.site.side_effect = mutations.NetlifyError("Netlify couldn't find the site.")

    with pytest.raises(GraphQLError, match="couldn't find the site"):
        _create()

    mocks.sync_model.objects.create.assert_not_called()


@pytest.mark.parametrize(
    ("env_access", "permission", "message"),
    [
        (False, True, "access to this environment"),
        (True, False, "permission to create Integrations"),
    ],
)
def test_create_requires_access_and_permission(monkeypatch, env_access, permission, message):
    mocks = _patch_create(monkeypatch, env_access=env_access, permission=permission)

    with pytest.raises(GraphQLError, match=message):
        _create()

    mocks.sync_model.objects.create.assert_not_called()
