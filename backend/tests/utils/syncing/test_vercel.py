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


def _env(key, value, var_type="encrypted", target="production"):
    return {
        "id": f"id-{key}",
        "key": key,
        "value": value,
        "type": var_type,
        "target": [target],
    }


class FakeVercel:
    """The project environment variable API, as far as the sync uses it."""

    def __init__(self):
        self.envs = []
        self.calls = []
        self.payload = None
        self.upsert_response = None
        self.delete_response = None
        self.custom_environments = []

    def ids(self):
        return {env["key"]: env["id"] for env in self.envs}

    @staticmethod
    def _written_by(env, var):
        return (
            env["key"] == var["key"]
            and not env.get("gitBranch")
            and env.get("target") == var.get("target")
            and env.get("customEnvironmentIds") == var.get("customEnvironmentIds")
        )

    def request(self, method, url, headers=None, json=None):
        self.calls.append(method)
        if method == "GET":
            return _response(200, {"envs": [dict(env) for env in self.envs]})
        if method == "DELETE":
            if self.delete_response:
                response, self.delete_response = self.delete_response, None
                return response
            self.envs = [env for env in self.envs if env["id"] not in json["ids"]]
            return _response(200)
        assert method == "POST" and "upsert=true" in url
        self.payload = json
        if self.upsert_response:
            return self.upsert_response
        created, failed = [], []
        for var in json:
            current = next((e for e in self.envs if self._written_by(e, var)), None)
            if current is None:
                self.envs.append({"id": f"new-{var['key']}", **var})
            elif current.get("configurationId"):
                error = {"code": "ENV_CONFLICT", "envVarKey": var["key"]}
                failed.append({"error": error})
                continue
            else:
                current.update(var)
            created.append(var)
        return _response(201, {"created": created, "failed": failed})


@pytest.fixture
def api():
    fake = FakeVercel()
    with (
        patch.object(vercel.requests, "request", side_effect=fake.request),
        patch.object(vercel, "get_vercel_credentials", return_value="token"),
        patch.object(
            vercel,
            "get_project_custom_environments",
            side_effect=lambda *args: fake.custom_environments,
        ),
    ):
        yield fake


def _sync(secrets, secret_type="encrypted", environment="production"):
    return sync_vercel_secrets(
        [(s[0], s[1], s[2] if len(s) > 2 else "") for s in secrets],
        "cred-1",
        "prj_1",
        "team_1",
        environment,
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


def test_variable_vercel_will_not_write_over_is_replaced(api):
    owned = _env("OWNED", "ciphertext", target="preview")
    owned["configurationId"] = "icfg_1"
    api.envs = [owned, {**owned, "id": "id-OWNED-branch", "gitBranch": "feature"}]

    ok, meta = _sync([("OWNED", "new")], environment="preview")

    assert ok, meta
    assert [env["id"] for env in api.envs] == ["id-OWNED-branch", "new-OWNED"]
    # It is deleted only once Vercel has refused the write
    assert api.calls == ["GET", "POST", "DELETE", "POST"]


def test_failed_removal_does_not_stop_the_other_environments(api):
    api.custom_environments = [{"id": "env_ci", "slug": "ci"}]
    api.envs = [_env("REMOVED", "ciphertext")]
    api.delete_response = _response(
        403, {"error": {"code": "forbidden", "message": "Not allowed."}}
    )

    ok, meta = _sync([("KEPT", "value")], environment="all")

    assert not ok
    assert meta["message"].split("\n")[:2] == [
        "Successfully synced to production: 1 total, 0 updated, 0 deleted",
        "Failed to remove unused variables from production: Not allowed. (HTTP 403)",
    ]
    assert meta["message"].endswith(
        "Successfully synced to ci: 1 total, 0 updated, 0 deleted"
    )
    written = [e.get("target") or e["customEnvironmentIds"] for e in api.envs[1:]]
    assert written == [["production"], ["preview"], ["development"], ["env_ci"]]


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


def _listing(pages):
    """requests.get over Vercel lists, each a list of (items, next page's `until`)."""
    calls = []

    def get(url, headers=None, params=None):
        calls.append((url, params))
        key = "teams" if url.endswith("/v2/teams") else "projects"
        listed = pages[key]
        index = [until for _, until in listed].index(params["until"]) + 1 if "until" in params else 0
        if index >= len(listed):
            return _response(500, {})
        items, until = listed[index]
        return _response(200, {key: items, "pagination": {"next": until}})

    return get, calls


def _list_projects(pages):
    get, calls = _listing(pages)
    with (
        patch.object(vercel.requests, "get", side_effect=get),
        patch.object(vercel, "get_vercel_credentials", return_value="token"),
        patch.object(vercel, "get_project_custom_environments", return_value=[]),
    ):
        return vercel.list_vercel_projects("cred-1"), calls


def test_every_page_of_teams_and_projects_is_listed():
    """A sync's project beyond the first page couldn't be chosen, or kept when editing it."""
    teams, calls = _list_projects(
        {
            "teams": [
                ([{"id": "team_1", "name": "Acme"}], 1700000002),
                ([{"id": "team_2", "name": "Labs"}], None),
            ],
            "projects": [
                ([{"id": "prj_1", "name": "web"}], 1700000001),
                ([{"id": "prj_2", "name": "docs"}], None),
            ],
        }
    )

    assert [team["team_name"] for team in teams] == ["Acme", "Labs"]
    assert [project["id"] for project in teams[0]["projects"]] == ["prj_1", "prj_2"]
    assert calls[:2] == [
        ("https://api.vercel.com/v2/teams", {"limit": 100}),
        ("https://api.vercel.com/v2/teams", {"limit": 100, "until": 1700000002}),
    ]


def test_a_page_that_comes_back_again_ends_the_listing():
    page = ([{"id": "prj_1", "name": "web"}], 1700000001)

    teams, calls = _list_projects(
        {"teams": [([{"id": "team_1", "name": "Acme"}], None)], "projects": [page, page]}
    )

    assert [project["id"] for project in teams[0]["projects"]] == ["prj_1"]
    assert len(calls) == 3


def test_projects_listed_before_a_page_fails_are_kept():
    teams, _ = _list_projects(
        {
            "teams": [([{"id": "team_1", "name": "Acme"}], None)],
            # The second page is refused
            "projects": [([{"id": "prj_1", "name": "web"}], 1700000001)],
        }
    )

    assert [project["id"] for project in teams[0]["projects"]] == ["prj_1"]
