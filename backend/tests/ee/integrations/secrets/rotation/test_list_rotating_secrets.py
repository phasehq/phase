"""rotatingSecrets for a whole organisation: only what the caller can reach and may
read, checked once per app and environment."""

from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from ee.integrations.secrets.rotation.graphene import queries


def _secret(secret_id, env_id, app_id="app-1"):
    env = SimpleNamespace(id=env_id, app_id=app_id, app=SimpleNamespace(id=app_id))
    return SimpleNamespace(id=secret_id, environment=env, environment_id=env_id)


@pytest.fixture
def mocks(monkeypatch):
    org_model = MagicMock()
    org_model.objects.get.return_value = SimpleNamespace(id="org-1")
    monkeypatch.setattr(queries, "Organisation", org_model)

    rotating_model = MagicMock()
    rotating_model.objects.filter.return_value.select_related.return_value = [
        _secret("rs-1", "env-1"),
        _secret("rs-2", "env-1"),
        # An environment of the same app that the caller isn't provisioned for
        _secret("rs-3", "env-2"),
        _secret("rs-4", "env-3", app_id="app-2"),
    ]
    monkeypatch.setattr(queries, "RotatingSecret", rotating_model)

    app_access = MagicMock(side_effect=lambda user_id, app_id: app_id == "app-1")
    env_access = MagicMock(side_effect=lambda user_id, env_id: env_id != "env-2")
    permission = MagicMock(return_value=True)
    monkeypatch.setattr(queries, "user_can_access_app", app_access)
    monkeypatch.setattr(queries, "user_can_access_environment", env_access)
    monkeypatch.setattr(queries, "user_has_permission", permission)
    return SimpleNamespace(
        rotating_model=rotating_model,
        app_access=app_access,
        env_access=env_access,
        permission=permission,
    )


def _list():
    info = MagicMock()
    info.context.user.userId = "user-1"
    return queries.resolve_rotating_secrets(None, info, org_id="org-1")


def test_lists_only_what_the_caller_can_reach(mocks):
    assert [rs.id for rs in _list()] == ["rs-1", "rs-2"]
    filters = mocks.rotating_model.objects.filter.call_args.kwargs
    assert filters == {
        "deleted_at__isnull": True,
        "environment__app__organisation_id": "org-1",
    }


def test_checks_access_once_per_app_and_environment(mocks):
    _list()
    assert [call.args[1] for call in mocks.app_access.call_args_list] == ["app-1", "app-2"]
    # Not for an environment whose app is already out of reach
    assert [call.args[1] for call in mocks.env_access.call_args_list] == ["env-1", "env-2"]


def test_lists_nothing_without_permission(mocks):
    mocks.permission.return_value = False
    assert _list() == []


def test_permission_is_decided_per_app_where_a_teams_role_can_stand_in(mocks):
    """The member's own role may read rotating secrets, but the team they reach
    an app through may not, or the other way round."""
    mocks.app_access.side_effect = None
    mocks.app_access.return_value = True
    mocks.permission.side_effect = lambda user, action, resource, org, is_app, app: (
        app.id == "app-2"
    )

    assert [rs.id for rs in _list()] == ["rs-4"]
    assert {call.kwargs["app"].id for call in mocks.permission.call_args_list} == {
        "app-1",
        "app-2",
    }
