import json
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import unquote, urlparse

import pytest

from api.utils.syncing.netlify import main as netlify
from api.utils.syncing.netlify.main import (
    sync_netlify_secrets,
    validate_netlify_context,
)

ACCOUNT = "acct1"
SITE = "site-1"
CONTEXTS = ("production", "deploy-preview", "branch-deploy", "dev", "dev-server")


def _response(status, body=None, headers=None):
    return SimpleNamespace(
        status_code=status,
        headers=headers or {},
        json=lambda: body if body is not None else {},
    )


class FakeNetlify:
    """The site-level environment variable API, as far as the sync uses it."""

    def __init__(self):
        self.vars = {}
        self.calls = []
        self.next_id = 0
        self.rejected = {}

    def add(self, key, values, is_secret=False, scopes=None):
        self.vars[key] = {
            "key": key,
            "scopes": scopes or ["builds", "functions", "runtime", "post_processing"],
            "is_secret": is_secret,
            "values": [self._value(**value) for value in values],
        }

    def _value(self, context, value, context_parameter=None):
        self.next_id += 1
        entry = {"id": f"v{self.next_id}", "context": context, "value": value}
        if context_parameter:
            entry["context_parameter"] = context_parameter
        return entry

    def values(self, key):
        return {
            (v["context"], v.get("context_parameter")): v["value"]
            for v in self.vars[key]["values"]
        }

    def _view(self, var):
        shown = json.loads(json.dumps(var))
        if var["is_secret"]:
            for value in shown["values"]:
                if value["context"] != "dev":
                    value["value"] = ""
        return shown

    def request(self, method, url, headers, timeout, allow_redirects, params=None, json=None):
        path = unquote(urlparse(url).path).removeprefix("/api/v1")
        assert params == {"site_id": SITE}
        self.calls.append((method, path))
        parts = path.split("/")
        assert parts[1:4] == ["accounts", ACCOUNT, "env"]
        key = parts[4] if len(parts) > 4 else None
        if key in self.rejected:
            return _response(422, {"message": self.rejected[key]})
        if method == "GET":
            return _response(200, [self._view(var) for var in self.vars.values()])
        if method == "POST":
            for var in json:
                if var["key"] in self.rejected:
                    return _response(422, {"message": self.rejected[var["key"]]})
            for var in json:
                assert var["key"] not in self.vars
                self.add(var["key"], var["values"], var.get("is_secret", False), var.get("scopes"))
            return _response(201, [])
        var = self.vars.get(key)
        if var is None:
            return _response(404, {"message": "Not found"})
        if method == "PATCH":
            current = [
                v
                for v in var["values"]
                if v["context"] == json["context"]
                and v.get("context_parameter") == json.get("context_parameter")
            ]
            if current:
                current[0]["value"] = json["value"]
            else:
                var["values"].append(self._value(**json))
            return _response(201, {})
        if method == "PUT":
            self.add(key, json["values"], json["is_secret"], json.get("scopes"))
            return _response(200, {})
        if method == "DELETE":
            if len(parts) == 7:
                var["values"] = [v for v in var["values"] if v["id"] != parts[6]]
            else:
                del self.vars[key]
            return _response(204)
        raise AssertionError(method)


@pytest.fixture
def api():
    fake = FakeNetlify()
    with patch.object(netlify.requests, "request", side_effect=fake.request), patch.object(
        netlify, "get_netlify_token", return_value="token"
    ):
        yield fake


def _sync(secrets, context="production", branch=None, secret=False):
    return sync_netlify_secrets(
        [(s[0], s[1], "", s[2] if len(s) > 2 else "secret") for s in secrets],
        "cred-1",
        ACCOUNT,
        SITE,
        context,
        branch,
        secret,
        "my-site",
    )


def test_each_key_gets_a_value_for_the_context(api):
    ok, meta = _sync([("API_URL", "https://api"), ("TOKEN", "t")])

    assert ok, meta
    assert api.values("API_URL") == {("production", None): "https://api"}
    assert "Netlify my-site (Production): 2 created" in meta["message"]


def test_a_resync_writes_only_what_changed_and_leaves_other_contexts(api):
    api.add("A", [{"context": "production", "value": "1"}, {"context": "dev", "value": "d"}])
    api.add("B", [{"context": "production", "value": "2"}])
    api.add("GONE", [{"context": "production", "value": "x"}, {"context": "dev", "value": "y"}])
    api.add("GONE_TOO", [{"context": "production", "value": "z"}])
    api.add("OTHER", [{"context": "deploy-preview", "value": "keep"}])

    ok, meta = _sync([("A", "1"), ("B", "changed")])

    assert ok, meta
    assert [c for c in api.calls if c[0] != "GET"] == [
        ("PATCH", "/accounts/acct1/env/B"),
        ("DELETE", "/accounts/acct1/env/GONE/value/v4"),
        ("DELETE", "/accounts/acct1/env/GONE_TOO"),
    ]
    assert api.values("A") == {("production", None): "1", ("dev", None): "d"}
    assert api.values("GONE") == {("dev", None): "y"}
    assert "GONE_TOO" not in api.vars and "OTHER" in api.vars
    assert "0 created, 1 updated, 1 unchanged, 2 deleted" in meta["message"]


def test_one_value_for_every_context_is_split_so_only_this_one_changes(api):
    api.add(
        "A",
        [
            {"context": "all", "value": "shared"},
            {"context": "branch", "context_parameter": "staging", "value": "s"},
        ],
    )

    ok, meta = _sync([("A", "prod-only")])

    assert ok, meta
    assert api.values("A") == {
        **{(context, None): "shared" for context in CONTEXTS if context != "production"},
        ("production", None): "prod-only",
        ("branch", "staging"): "s",
    }


def test_a_branch_value(api):
    ok, meta = _sync([("A", "1")], context="branch", branch="staging")

    assert ok, meta
    assert api.values("A") == {("branch", "staging"): "1"}
    assert "(the staging branch)" in meta["message"]


def test_all_contexts_leaves_a_variable_with_values_per_context(api):
    api.add("A", [{"context": "production", "value": "p"}])
    api.add("GONE", [{"context": "all", "value": "g"}])
    api.add("PER_CONTEXT", [{"context": "production", "value": "keep"}])

    ok, meta = _sync([("A", "everywhere"), ("B", "b")], context="all")

    assert not ok
    assert "A: has its own value for some deploy contexts" in meta["message"]
    assert api.values("A") == {("production", None): "p"}
    assert api.values("B") == {("all", None): "b"}
    assert "GONE" not in api.vars and "PER_CONTEXT" in api.vars


def test_phase_secrets_become_netlify_secrets_and_config_stays_plain(api):
    api.add("MINE", [{"context": "production", "value": "old"}], scopes=["builds"])
    api.add(
        "SHARED",
        [{"context": "production", "value": "p"}, {"context": "deploy-preview", "value": "dp"}],
    )
    api.add("LOCAL", [{"context": "production", "value": "p"}, {"context": "dev", "value": "d"}])

    ok, meta = _sync(
        [
            ("NEW", "n", "sealed"),
            ("MINE", "m"),
            ("SHARED", "s"),
            ("LOCAL", "l"),
            ("PUBLIC_URL", "u", "config"),
            ("NEXT_PUBLIC_API", "https://api"),
        ],
        secret=True,
    )

    assert not ok
    assert api.vars["NEW"]["is_secret"] and api.vars["NEW"]["scopes"] == netlify.SECRET_SCOPES
    assert api.vars["MINE"]["is_secret"] and api.vars["MINE"]["scopes"] == ["builds"]
    assert api.values("MINE") == {("production", None): "m"}
    assert api.vars["LOCAL"]["is_secret"]
    assert api.values("LOCAL") == {("production", None): "l", ("dev", None): "d"}
    assert not api.vars["PUBLIC_URL"]["is_secret"]
    assert not api.vars["NEXT_PUBLIC_API"]["is_secret"]
    assert not api.vars["SHARED"]["is_secret"] and api.values("SHARED")[("production", None)] == "p"
    assert "SHARED: exists in Netlify without the secret flag" in meta["message"]


def test_a_post_processing_only_variable_isnt_made_secret(api):
    api.add("A", [{"context": "production", "value": "old"}], scopes=["post_processing"])

    ok, meta = _sync([("A", "new")], secret=True)

    assert not ok and "only used in post processing" in meta["message"]
    assert not api.vars["A"]["is_secret"] and api.values("A") == {("production", None): "old"}


def test_a_secret_variable_is_rewritten_because_its_value_cant_be_read(api):
    api.add("A", [{"context": "production", "value": "1"}], is_secret=True)

    ok, meta = _sync([("A", "1")])

    assert ok, meta
    assert ("PATCH", "/accounts/acct1/env/A") in api.calls


@pytest.mark.parametrize(
    ("secrets", "message"),
    [
        ([("1BAD", "x")], "Rename: 1BAD"),
        ([("BIG", "x" * 5001)], "Too long: BIG"),
    ],
)
def test_nothing_is_written_when_a_key_cant_be_synced(api, secrets, message):
    api.add("A", [{"context": "production", "value": "1"}])

    ok, meta = _sync(secrets)

    assert not ok
    assert "Nothing was synced" in meta["message"] and message in meta["message"]
    assert api.calls == [] and "A" in api.vars


def test_reserved_keys_are_skipped_and_kept(api):
    api.add("URL", [{"context": "production", "value": "https://site"}])

    ok, meta = _sync([("URL", "x"), ("A", "1")])

    assert ok, meta
    assert api.values("URL") == {("production", None): "https://site"}
    assert "skipped: URL" in meta["message"]


def test_an_empty_path_doesnt_wipe_the_site(api):
    api.add("A", [{"context": "production", "value": "1"}])

    ok, meta = _sync([])

    assert not ok and "nothing was synced" in meta["message"]
    assert "A" in api.vars


def test_a_rejected_value_fails_on_its_own(api):
    api.rejected["BAD"] = "Value is invalid"

    ok, meta = _sync([("BAD", "x"), ("GOOD", "y")])

    assert not ok
    assert "BAD: Value is invalid (HTTP 422)" in meta["message"]
    assert api.values("GOOD") == {("production", None): "y"}


def test_a_write_netlify_refuses_fails_on_its_own(api):
    real = api.request

    def request(method, url, *args, **kwargs):
        if method == "POST" and kwargs["json"][0]["key"] == "PAID":
            return _response(403, {"code": 403, "message": "Upgrade your Netlify account to set specific scopes"})
        return real(method, url, *args, **kwargs)

    with patch.object(netlify.requests, "request", side_effect=request):
        ok, meta = _sync([("PAID", "x"), ("FREE", "y")])

    assert not ok
    assert "PAID: Netlify refused: Upgrade your Netlify account" in meta["message"]
    assert api.values("FREE") == {("production", None): "y"}


def test_a_brief_outage_is_retried(api):
    failures = [True]
    real = api.request

    def request(*args, **kwargs):
        if failures:
            failures.pop()
            return _response(502)
        return real(*args, **kwargs)

    with patch.object(netlify.requests, "request", side_effect=request), patch.object(netlify.time, "sleep"):
        ok, meta = _sync([("A", "1")])

    assert ok, meta


def test_a_rejected_token_stops_the_sync():
    with patch.object(
        netlify.requests, "request", return_value=_response(401, {"message": "Unauthorized"})
    ), patch.object(netlify, "get_netlify_token", return_value="token"):
        ok, meta = _sync([("A", "1")])

    assert not ok and "rejected the access token" in meta["message"]


def test_rate_limits_are_waited_out(api):
    limited = [True]
    real = api.request

    def request(*args, **kwargs):
        if limited:
            limited.pop()
            return _response(429, headers={"X-RateLimit-Reset": "0"})
        return real(*args, **kwargs)

    with patch.object(netlify.requests, "request", side_effect=request), patch.object(
        netlify.time, "sleep"
    ) as sleep:
        ok, meta = _sync([("A", "1")])

    assert ok, meta
    sleep.assert_called_once_with(1)


@pytest.mark.parametrize(
    ("context", "branch", "secret", "valid"),
    [
        ("production", None, True, True),
        ("branch", "release/*", True, True),
        ("branch", None, False, False),
        ("branch", "bad branch", False, False),
        ("dev", None, True, False),
        ("all", None, True, False),
        ("all", None, False, True),
        ("staging", None, False, False),
    ],
)
def test_contexts(context, branch, secret, valid):
    if valid:
        validate_netlify_context(context, branch, secret)
    else:
        with pytest.raises(ValueError):
            validate_netlify_context(context, branch, secret)


def test_sites_are_listed_page_by_page_and_an_unreadable_team_is_skipped():
    pages = {
        "/accounts": _response(200, [{"id": "a1", "name": "Mine", "slug": "mine"}, {"id": "a2", "slug": "saml"}]),
        ("/mine/sites", 1): _response(200, [{"id": f"s{i}", "name": f"site-{i:02}"} for i in range(50)]),
        ("/mine/sites", 2): _response(200, [{"id": "s50", "name": "site-50", "ssl_url": "https://x"}]),
        ("/saml/sites", 1): _response(403, {"message": "SAML required"}),
    }

    def request(method, url, headers, timeout, allow_redirects, params=None, json=None):
        path = urlparse(url).path.removeprefix("/api/v1")
        return pages[path] if path == "/accounts" else pages[(path, params["page"])]

    with patch.object(netlify.requests, "request", side_effect=request), patch.object(
        netlify, "get_netlify_token", return_value="token"
    ):
        teams = netlify.list_netlify_sites("cred-1")

    assert [team["id"] for team in teams] == ["a1"]
    assert len(teams[0]["sites"]) == 51 and teams[0]["sites"][-1]["url"] == "https://x"


def test_a_malformed_token_is_refused_without_being_sent():
    with patch.object(netlify, "get_credentials", return_value={"access_token": "nfp_x\nX-Evil: 1"}), patch.object(
        netlify.requests, "request"
    ) as request:
        ok, meta = _sync([("A", "1")])

    assert not ok and "isn't valid" in meta["message"] and "nfp_x" not in meta["message"]
    request.assert_not_called()


def test_the_job_checks_the_provider_and_takes_the_sites_lock():
    from unittest.mock import MagicMock

    from api.tasks import syncing as tasks

    env_sync = MagicMock(options={"site": {"id": SITE, "name": "my-site"}, "account": {"id": ACCOUNT}, "context": "production"})
    env_sync.authentication.provider = "netlify"
    connection = MagicMock()
    with patch.object(tasks, "handle_sync_event") as handle, patch.object(
        tasks, "sync_netlify_secrets", return_value=(True, {})
    ) as sync, patch.object(tasks.django_rq, "get_connection", return_value=connection):
        tasks.perform_netlify_sync(env_sync)
        _, run = handle.call_args.args
        run([])
        env_sync.authentication.provider = "vercel"
        ok, meta = run([])

    assert handle.call_args.kwargs == {"include_type": True}
    connection.lock.assert_called_with(f"netlify-sync:{SITE}", timeout=900, blocking_timeout=600)
    connection.lock.return_value.release.assert_called_once()
    assert sync.call_count == 1 and not ok and "can't be used with Netlify" in meta["message"]
