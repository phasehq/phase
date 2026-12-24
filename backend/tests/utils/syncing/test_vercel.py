from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlparse

import pytest

from api.utils.syncing.vercel import main as vercel
from api.utils.syncing.vercel.main import sync_vercel_secrets


def _response(status, body=None, text=""):
    return SimpleNamespace(
        status_code=status,
        headers={},
        text=text,
        json=lambda: body if body is not None else {},
    )


def _env(key, value, var_type="encrypted"):
    return {
        "id": f"id-{key}",
        "key": key,
        "value": value,
        "type": var_type,
        "target": ["production"],
    }


class FakeVercel:
    """The project environment variable API, as far as the sync uses it."""

    def __init__(self):
        self.envs = []
        self.calls = []
        self.upsert_response = None

    def ids(self):
        return {env["key"]: env["id"] for env in self.envs}

    def request(self, method, url, headers=None, json=None):
        self.calls.append(method)
        if method == "GET":
            return _response(200, {"envs": [dict(env) for env in self.envs]})
        if method == "DELETE":
            env_id = urlparse(url).path.rsplit("/", 1)[-1]
            self.envs = [env for env in self.envs if env["id"] != env_id]
            return _response(200)
        assert method == "POST" and "upsert=true" in url
        if self.upsert_response:
            return self.upsert_response
        for var in json:
            current = [env for env in self.envs if env["key"] == var["key"]]
            if current:
                current[0].update(var)
            else:
                self.envs.append({"id": f"new-{var['key']}", **var})
        return _response(201, {"created": json, "failed": []})


@pytest.fixture
def api():
    fake = FakeVercel()
    with (
        patch.object(vercel.requests, "request", side_effect=fake.request),
        patch.object(vercel, "get_vercel_credentials", return_value="token"),
        patch.object(vercel, "get_project_custom_environments", return_value=[]),
    ):
        yield fake


def _sync(secrets, secret_type="encrypted"):
    return sync_vercel_secrets(
        [(key, value, "") for key, value in secrets],
        "cred-1",
        "prj_1",
        "team_1",
        "production",
        secret_type,
    )


def test_existing_variables_are_updated_in_place(api):
    api.envs = [
        _env("KEPT", "ciphertext"),
        _env("RETYPED", "old", "plain"),
        _env("REMOVED", "ciphertext"),
    ]

    ok, meta = _sync([("KEPT", "new"), ("RETYPED", "new"), ("ADDED", "value")])

    assert ok, meta
    assert api.ids() == {"KEPT": "id-KEPT", "RETYPED": "id-RETYPED", "ADDED": "new-ADDED"}
    assert [env["value"] for env in api.envs] == ["new", "new", "value"]
    assert api.envs[1]["type"] == "encrypted"
    # A variable removed from Phase goes only once the others are saved
    assert api.calls == ["GET", "POST", "DELETE"]
    assert "3 total, 2 updated, 1 deleted" in meta["message"]


def test_failed_request_removes_nothing(api):
    api.envs = [_env("KEPT", "ciphertext"), _env("REMOVED", "ciphertext")]
    api.upsert_response = _response(400, text="project document is too large")

    ok, meta = _sync([("KEPT", "new"), ("ADDED", "value")])

    assert not ok
    assert "too large" in meta["message"]
    assert api.ids() == {"KEPT": "id-KEPT", "REMOVED": "id-REMOVED"}


def test_refused_variable_fails_the_sync(api):
    api.envs = [_env("REMOVED", "ciphertext")]
    # Vercel lists a variable in both when a policy objects but it is saved
    api.upsert_response = _response(
        201,
        {
            "created": [{"key": "SAVED"}],
            "failed": [
                {"error": {"code": "BAD_REQUEST", "envVarKey": "REFUSED"}},
                {"error": {"code": "POLICY", "envVarKey": "SAVED"}},
            ],
        },
    )

    ok, meta = _sync([("SAVED", "value"), ("REFUSED", "value")])

    assert not ok
    assert meta["message"] == (
        "Failed to sync 1 of 2 secrets to production: "
        "Vercel refused REFUSED (BAD_REQUEST)"
    )
    assert api.ids() == {}
