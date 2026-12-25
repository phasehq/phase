from types import SimpleNamespace
from unittest.mock import patch

import pytest

from api.utils.syncing.vercel import main as vercel
from api.utils.syncing.vercel.main import sync_vercel_secrets


def _response(status, body=None):
    return SimpleNamespace(
        status_code=status,
        headers={},
        text="",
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
        self.payload = None
        self.upsert_response = None

    def ids(self):
        return {env["key"]: env["id"] for env in self.envs}

    def request(self, method, url, headers=None, json=None):
        self.calls.append(method)
        if method == "GET":
            return _response(200, {"envs": [dict(env) for env in self.envs]})
        if method == "DELETE":
            self.envs = [env for env in self.envs if env["id"] not in json["ids"]]
            return _response(200)
        assert method == "POST" and "upsert=true" in url
        self.payload = json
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
        [(s[0], s[1], s[2] if len(s) > 2 else "") for s in secrets],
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
    # A variable removed from Phase goes only once the others are saved
    assert api.calls == ["GET", "POST", "DELETE"]
    assert "3 total, 2 updated, 1 deleted" in meta["message"]


def test_reserved_keys_are_skipped_and_long_comments_cut(api):
    ok, meta = _sync([("TZ", "UTC"), ("KEPT", "value", "c" * 600)])

    assert ok, meta
    assert [var["key"] for var in api.payload] == ["KEPT"]
    assert len(api.payload[0]["comment"]) == 500
    assert meta["message"].endswith("Skipped keys reserved by Vercel: TZ")


def test_variable_created_by_an_integration_is_replaced(api):
    api.envs = [{**_env("OWNED", "ciphertext"), "configurationId": "icfg_1"}]

    ok, meta = _sync([("OWNED", "new")])

    assert ok, meta
    assert api.ids() == {"OWNED": "new-OWNED"}
    assert api.calls == ["GET", "DELETE", "POST"]


def test_failed_request_removes_nothing(api):
    api.envs = [_env("KEPT", "ciphertext"), _env("REMOVED", "ciphertext")]
    api.upsert_response = _response(
        400, {"error": {"code": "bad_request", "message": "Invalid request."}}
    )

    ok, meta = _sync([("KEPT", "new"), ("ADDED", "value")])

    assert not ok
    assert meta["message"] == (
        "Failed to sync secrets to production: Invalid request. (HTTP 400)"
    )
    assert api.ids() == {"KEPT": "id-KEPT", "REMOVED": "id-REMOVED"}


def test_refused_variable_fails_the_sync(api):
    api.envs = [_env("REMOVED", "ciphertext")]
    # Vercel lists a variable in both when a policy objects but it is saved
    api.upsert_response = _response(
        201,
        {
            "created": [{"key": "SAVED"}],
            "failed": [
                {
                    "error": {
                        "code": "invalid_value",
                        "envVarKey": "REFUSED",
                        "key": "value",
                        "value": "s3cret",
                        "message": "s3cret is not a valid value",
                    }
                },
                {"error": {"code": "policy", "envVarKey": "SAVED"}},
            ],
        },
    )

    ok, meta = _sync([("SAVED", "value"), ("REFUSED", "s3cret")])

    assert not ok
    assert meta["message"] == (
        "Failed to sync 1 of 2 secrets to production: "
        "Vercel refused REFUSED (invalid_value)"
    )
    assert api.ids() == {}
