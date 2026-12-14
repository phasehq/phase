"""GraphQL for the CLI login approval page: reading a login request, handing
in the sealed token, and denying. These run against the schema with the
configured middleware and need no database; pinning a token to a device is in
`test_webauth_device_pin.py`."""

import base64
import json
import time
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from django.core.cache import cache
from django.test import Client
from graphene_django.settings import graphene_settings
from graphql import GraphQLNonNull

from api.utils import webauth
from backend.schema import schema
from tests.webauth_fixtures import (
    LINK_KEY,
    SESSION_KEY,
    DeviceKey,
    client_body,
    open_body,
    sealed,
    wrapped_payload,
)

SIGNED_IN = SimpleNamespace(is_authenticated=True, userId="user-1")
SIGNED_OUT = SimpleNamespace(is_authenticated=False)

EXPIRED = "This login request has expired. Run `phase auth` again."
LINK_NOT_VALID = "This link is not valid."
ALREADY_APPROVED = "This login request has already been approved."
DENIED = "This login request was denied."
PAYLOAD_NOT_VALID = "The sealed token is not in the expected form."
UNAVAILABLE = "Login requests are unavailable right now. Try again shortly."

SESSION_QUERY = """
query Session($id: ID!, $key: String!) {
  webAuthSession(sessionId: $id, linkKey: $key) {
    id publicKey requestedType tokenName requestedLifetime ipAddress sameAddress status
    createdAt expiresAt
    client {
      cliVersion os osVersion arch kind model chip modelId hostname user
      terminal aiTool ssh container ci
    }
    device { name keyKind fingerprint }
  }
}
"""

SUBMIT = """
mutation Submit($id: ID!, $payload: String!, $key: String!) {
  submitWebAuthToken(sessionId: $id, wrappedPayload: $payload, linkKey: $key) { ok }
}
"""

DENY = """
mutation Deny($id: ID!, $key: String!) {
  denyWebAuthSession(sessionId: $id, linkKey: $key) { ok }
}
"""


class Clock:
    def __init__(self):
        self.now = (time.time() // 60) * 60 + 5.0

    def advance(self, seconds):
        self.now += seconds


@pytest.fixture(autouse=True)
def clock():
    cache.clear()
    clock = Clock()
    with patch("api.utils.webauth.time") as module:
        module.time.side_effect = lambda: clock.now
        yield clock
    cache.clear()


def _execute(query, variables=None, user=SIGNED_IN, ip="203.0.113.7", **meta):
    request = SimpleNamespace(user=user, META={"REMOTE_ADDR": ip, **meta}, session={})
    return schema.execute(
        query,
        variable_values=variables,
        context_value=request,
        middleware=[middleware() for middleware in graphene_settings.MIDDLEWARE],
    )


def _open(device_key=None, ip="203.0.113.7", **overrides):
    fields = webauth.validate_open_request(open_body(device_key, **overrides))
    session, poll_secret = webauth.open_session(fields, ip)
    return session["id"], poll_secret


def _session(session_id, key=LINK_KEY, **kwargs):
    result = _execute(SESSION_QUERY, {"id": session_id, "key": key}, **kwargs)
    assert result.errors is None, result.errors
    return result.data["webAuthSession"]


def _submit(session_id, payload=None, key=LINK_KEY, **kwargs):
    return _execute(
        SUBMIT,
        {
            "id": session_id,
            "payload": wrapped_payload() if payload is None else payload,
            "key": key,
        },
        **kwargs,
    )


def _deny(session_id, key=LINK_KEY, **kwargs):
    return _execute(DENY, {"id": session_id, "key": key}, **kwargs)


def _error(result, message, code):
    assert result.errors and len(result.errors) == 1, result
    assert result.errors[0].message == message
    assert (result.errors[0].extensions or {}).get("code") == code
    return result


def _poll(session_id, poll_secret):
    assert webauth.session_for_poll(session_id, poll_secret) is not None
    return webauth.session_state(session_id)


def _ttl(key):
    return cache._expire_info[cache.make_key(key)] - time.time()


# ---------------------------------------------------------------------------
# The schema, as the Console and the contract expect it
# ---------------------------------------------------------------------------


def _fields(type_name):
    return {
        name: str(field.type)
        for name, field in schema.graphql_schema.type_map[type_name].fields.items()
    }


def _arguments(field_name, root="mutation_type"):
    field = getattr(schema.graphql_schema, root).fields[field_name]
    return {name: str(argument.type) for name, argument in field.args.items()}


def test_the_session_type_matches_the_contract():
    assert _fields("WebAuthSessionType") == {
        "id": "ID",
        "publicKey": "String",
        "requestedType": "String",
        "tokenName": "String",
        "requestedLifetime": "Int",
        "ipAddress": "String",
        "sameAddress": "Boolean",
        "client": "WebAuthSessionClientType",
        "status": "String",
        "createdAt": "DateTime",
        "expiresAt": "DateTime",
        "device": "WebAuthSessionDeviceType",
    }
    assert _fields("WebAuthSessionClientType") == {
        **{
            name: "String"
            for name in (
                "cliVersion",
                "os",
                "osVersion",
                "arch",
                "kind",
                "model",
                "chip",
                "modelId",
                "hostname",
                "user",
                "terminal",
                "aiTool",
            )
        },
        "ssh": "Boolean",
        "container": "Boolean",
        "ci": "Boolean",
    }
    assert _fields("WebAuthSessionDeviceType") == {
        "name": "String!",
        "keyKind": "String!",
        "fingerprint": "String!",
    }


def test_the_session_type_carries_the_public_key_and_nothing_secret():
    """The request's public key is the only key the page is handed, to check
    against its link. The link key, the poll secret and the sealed token are
    never fields: the sealed token goes to the CLI alone."""
    for type_name in (
        "WebAuthSessionType",
        "WebAuthSessionDeviceType",
        "SubmitWebAuthTokenMutation",
        "DenyWebAuthSessionMutation",
    ):
        for name in _fields(type_name):
            lowered = name.lower()
            assert "key" not in lowered or name in ("keyKind", "publicKey"), (
                type_name,
                name,
            )
            assert "secret" not in lowered and "payload" not in lowered
            assert "wrapped" not in lowered and "digest" not in lowered
            assert "link" not in lowered


def test_the_device_type_matches_the_contract():
    assert _fields("DeviceType") == {
        "id": "ID!",
        "name": "String!",
        "kind": "String!",
        "model": "String!",
        "chip": "String!",
        "os": "String!",
        "osVersion": "String!",
        "keyKind": "String!",
        "fingerprint": "String!",
        "createdAt": "DateTime",
    }
    assert _fields("UserTokenType")["device"] == "DeviceType"
    assert _fields("ServiceAccountTokenType")["device"] == "DeviceType"


def test_the_query_and_mutations_match_the_contract():
    assert _arguments("webAuthSession", "query_type") == {
        "sessionId": "ID!",
        "linkKey": "String!",
    }
    query = schema.graphql_schema.query_type.fields["webAuthSession"]
    assert str(query.type) == "WebAuthSessionType"

    assert _arguments("submitWebAuthToken") == {
        "sessionId": "ID!",
        "wrappedPayload": "String!",
        "linkKey": "String!",
    }
    assert _arguments("denyWebAuthSession") == {
        "sessionId": "ID!",
        "linkKey": "String!",
    }
    assert _fields("SubmitWebAuthTokenMutation") == {"ok": "Boolean"}
    assert _fields("DenyWebAuthSessionMutation") == {"ok": "Boolean"}


@pytest.mark.parametrize(
    "mutation",
    [
        "createUserToken",
        "createServiceAccountToken",
        "createServerSideServiceAccountToken",
        "mintAgentToken",
    ],
)
def test_the_token_mutations_take_two_optional_pin_arguments(mutation):
    arguments = _arguments(mutation)

    assert arguments["pinSessionId"] == "ID"
    assert arguments["pinSessionKey"] == "String"
    # An Agent token is never kept for offline use; the others may be.
    assert arguments.get("offlineAccess") == (None if mutation == "mintAgentToken" else "Boolean")
    field = schema.graphql_schema.mutation_type.fields[mutation]
    for name in ("pinSessionId", "pinSessionKey"):
        assert not isinstance(field.args[name].type, GraphQLNonNull)


# ---------------------------------------------------------------------------
# webAuthSession
# ---------------------------------------------------------------------------


def test_a_pending_request_shows_what_the_cli_sent(clock):
    device = DeviceKey()
    session_id, _ = _open(device)

    session = _session(session_id)

    assert session["id"] == session_id
    # The key the page seals to, which it checks against the hash in its link.
    assert session["publicKey"] == SESSION_KEY
    assert webauth.link_key_for(session["publicKey"]) == LINK_KEY
    assert LINK_KEY not in json.dumps(session)
    assert session["requestedType"] == "personal"
    assert session["tokenName"] == "nimish@Nimishs-MacBook-Pro"
    assert session["requestedLifetime"] == 2592000
    assert session["ipAddress"] == "203.0.113.7"
    assert session["sameAddress"] is True
    assert session["status"] == "pending"
    assert session["client"] == client_body()
    assert session["device"] == {
        "name": "Nimish's MacBook Pro",
        "keyKind": "secure_enclave",
        "fingerprint": device.fingerprint,
    }
    assert len(session["device"]["fingerprint"]) == 16
    created = webauth.as_datetime(clock.now)
    assert session["createdAt"] == created.isoformat()
    assert session["expiresAt"] == webauth.as_datetime(clock.now + 600).isoformat()


def test_a_request_with_no_preferences_and_no_device():
    fields = webauth.validate_open_request({"publicKey": SESSION_KEY})
    stored, _ = webauth.open_session(fields, None)

    session = _session(stored["id"])

    assert session["requestedType"] is None
    assert session["tokenName"] is None
    assert session["requestedLifetime"] is None
    assert session["device"] is None
    assert session["ipAddress"] is None
    assert session["sameAddress"] is False
    assert set(session["client"].values()) == {None}


@pytest.mark.parametrize(
    "session_id",
    ["A" * 22, "", "short", "A" * 23, "A" * 21 + "!", "00000000-0000-0000-0000-000000000000"],
)
def test_an_unknown_or_malformed_request_is_null(session_id):
    _open()

    assert _session(session_id) is None


def test_an_expired_request_is_null(clock):
    session_id, _ = _open()
    clock.advance(599)
    assert _session(session_id) is not None

    clock.advance(1)

    assert _session(session_id) is None


def test_the_status_follows_approval_and_denial():
    approved, _ = _open()
    denied, _ = _open()

    assert _submit(approved).errors is None
    assert _deny(denied).errors is None

    assert _session(approved)["status"] == "complete"
    assert _session(denied)["status"] == "denied"


def test_a_request_the_cli_has_confirmed_is_null():
    session_id, _ = _open()
    _submit(session_id)
    webauth.complete_session(session_id)

    assert _session(session_id) is None


@pytest.mark.parametrize(
    "opener,browser,same",
    [
        ("203.0.113.7", "203.0.113.7", True),
        ("203.0.113.7", "203.0.113.8", False),
        ("2001:db8:1:2::10", "2001:db8:1:2:aaaa:bbbb:cccc:dddd", True),
        ("2001:db8:1:2::10", "2001:db8:1:3::10", False),
        ("203.0.113.7", "::ffff:203.0.113.7", True),
        ("203.0.113.7", "2001:db8:1:2::10", False),
        (None, "203.0.113.7", False),
        ("203.0.113.7", "", False),
        (None, "", False),
    ],
)
def test_same_address_compares_the_opener_with_this_browser(opener, browser, same):
    session_id, _ = _open(ip=opener)

    assert _session(session_id, ip=browser)["sameAddress"] is same


def test_the_browser_address_is_the_one_the_proxy_reports():
    session_id, _ = _open(ip="203.0.113.7")

    behind_proxy = _session(session_id, ip="10.0.0.1", HTTP_X_REAL_IP="203.0.113.7")
    other = _session(session_id, ip="203.0.113.7", HTTP_X_REAL_IP="198.51.100.9")

    assert behind_proxy["sameAddress"] is True
    assert other["sameAddress"] is False


def test_the_session_query_needs_a_signed_in_user():
    session_id, _ = _open()

    result = _execute(
        SESSION_QUERY, {"id": session_id, "key": LINK_KEY}, user=SIGNED_OUT
    )

    assert result.errors[0].message == "Authentication required"
    assert result.data == {"webAuthSession": None}


def test_the_session_query_checks_sign_in_without_the_middleware_too():
    session_id, _ = _open()
    request = SimpleNamespace(user=SIGNED_OUT, META={})

    result = schema.execute(
        SESSION_QUERY,
        variable_values={"id": session_id, "key": LINK_KEY},
        context_value=request,
    )

    assert result.errors[0].message == "Authentication required"


class _Unreachable:
    def __getattr__(self, name):
        def fail(*args, **kwargs):
            raise ConnectionError("Error 111 connecting to redis:6379.")

        return fail


def test_the_page_gets_a_plain_error_when_the_cache_cannot_be_reached():
    session_id, _ = _open()

    with patch("api.utils.webauth.cache", _Unreachable()):
        query = _execute(SESSION_QUERY, {"id": session_id, "key": LINK_KEY})
        submit = _submit(session_id)
        deny = _deny(session_id)

    for result in (query, submit, deny):
        _error(result, UNAVAILABLE, "WEBAUTH_UNAVAILABLE")
        assert "redis" not in str(result.errors)


# ---------------------------------------------------------------------------
# submitWebAuthToken
# ---------------------------------------------------------------------------


def test_the_sealed_token_reaches_the_cli():
    session_id, poll_secret = _open()

    result = _submit(session_id)

    assert result.errors is None
    assert result.data == {"submitWebAuthToken": {"ok": True}}
    status, payload = _poll(session_id, poll_secret)
    assert status == "complete"
    assert json.loads(payload) == json.loads(wrapped_payload())


def test_the_sealed_token_cannot_be_read_back_through_graphql():
    session_id, _ = _open()
    _submit(session_id)

    session = _session(session_id)

    assert "ph:xw1" not in json.dumps(session)


@pytest.mark.parametrize(
    "key",
    [
        "cd" * 32,
        LINK_KEY.upper(),
        LINK_KEY[:-1],
        LINK_KEY + "ab",
        " " + LINK_KEY,
        LINK_KEY + "\n",
        "",
        "é" * 64,
        # The request's key itself is not its link key.
        SESSION_KEY,
        SESSION_KEY[:64],
    ],
)
def test_a_key_that_is_not_the_requests_link_key_is_refused(key):
    session_id, poll_secret = _open()

    _error(_submit(session_id, key=key), LINK_NOT_VALID, "WEBAUTH_LINK_INVALID")
    _error(_deny(session_id, key=key), LINK_NOT_VALID, "WEBAUTH_LINK_INVALID")
    # Nor is the request shown: its key is handed only to someone who holds
    # the link.
    shown = _execute(SESSION_QUERY, {"id": session_id, "key": key})
    _error(shown, LINK_NOT_VALID, "WEBAUTH_LINK_INVALID")
    assert shown.data == {"webAuthSession": None}
    assert SESSION_KEY not in json.dumps(shown.formatted)

    assert _poll(session_id, poll_secret) == ("pending", None)


def test_the_key_is_compared_in_constant_time():
    session_id, _ = _open()

    with patch("api.utils.webauth.hmac.compare_digest", return_value=False) as compare:
        result = _submit(session_id)

    _error(result, LINK_NOT_VALID, "WEBAUTH_LINK_INVALID")
    compare.assert_called_once_with(LINK_KEY, LINK_KEY)


def test_a_request_can_be_approved_once():
    session_id, poll_secret = _open()
    first = wrapped_payload(pss=sealed("1"))
    second = wrapped_payload(pss=sealed("2"))

    assert _submit(session_id, first).errors is None
    _error(_submit(session_id, second), ALREADY_APPROVED, "WEBAUTH_ALREADY_APPROVED")
    _error(_submit(session_id, first), ALREADY_APPROVED, "WEBAUTH_ALREADY_APPROVED")

    _, payload = _poll(session_id, poll_secret)
    assert json.loads(payload)["pss"] == sealed("1")


def test_two_approvals_at_once_keep_only_the_first():
    """Both pass the pending check; the cache's add() lets one through."""
    session_id, poll_secret = _open()

    with patch("api.utils.webauth._require_pending"):
        assert _submit(session_id, wrapped_payload(pss=sealed("1"))).errors is None
        late = _submit(session_id, wrapped_payload(pss=sealed("2")))

    _error(late, ALREADY_APPROVED, "WEBAUTH_ALREADY_APPROVED")
    assert json.loads(_poll(session_id, poll_secret)[1])["pss"] == sealed("1")


@pytest.mark.parametrize("session_id", ["A" * 22, "short", ""])
def test_an_unknown_request_cannot_be_approved_or_denied(session_id):
    _error(_submit(session_id), EXPIRED, "WEBAUTH_EXPIRED")
    _error(_deny(session_id), EXPIRED, "WEBAUTH_EXPIRED")


def test_an_expired_request_cannot_be_approved_or_denied(clock):
    session_id, _ = _open()
    clock.advance(600)

    _error(_submit(session_id), EXPIRED, "WEBAUTH_EXPIRED")
    _error(_deny(session_id), EXPIRED, "WEBAUTH_EXPIRED")


def test_a_request_in_its_last_second_cannot_be_approved(clock):
    session_id, _ = _open()
    clock.advance(598.5)

    _error(_submit(session_id), EXPIRED, "WEBAUTH_EXPIRED")
    assert not [key for key in cache._cache if "webauth:payload:" in key]


def test_a_denied_request_cannot_be_approved():
    session_id, poll_secret = _open()
    _deny(session_id)

    _error(_submit(session_id), DENIED, "WEBAUTH_DENIED")

    assert _poll(session_id, poll_secret) == ("denied", None)


def test_the_sealed_token_waits_two_minutes_at_most():
    session_id, _ = _open()

    _submit(session_id)

    assert _ttl(f"webauth:payload:{session_id}") == pytest.approx(120, abs=5)
    # The request itself now ends just before the sealed token does, so it can
    # never be seen as pending, or approved, a second time.
    assert _ttl(f"webauth:session:{session_id}") == pytest.approx(119, abs=5)
    assert _ttl(f"webauth:session:{session_id}") < _ttl(f"webauth:payload:{session_id}")


def test_the_sealed_token_never_outlives_the_request(clock):
    session_id, _ = _open()
    clock.advance(540)

    _submit(session_id)

    assert _ttl(f"webauth:payload:{session_id}") == pytest.approx(60, abs=5)
    assert _ttl(f"webauth:session:{session_id}") == pytest.approx(59, abs=5)


def test_approval_does_not_bring_back_a_request_the_cli_removed():
    """The CLI can confirm between the moment the sealed token is stored and
    the moment the request is shortened."""
    session_id, _ = _open()
    real_touch = cache.touch

    def remove_then_touch(key, *args, **kwargs):
        webauth.complete_session(session_id)
        return real_touch(key, *args, **kwargs)

    with patch.object(cache, "touch", side_effect=remove_then_touch):
        _submit(session_id)

    assert not [key for key in cache._cache if "webauth:session:" in key]
    assert _session(session_id) is None


def test_an_approval_that_races_a_denial_withdraws():
    session_id, poll_secret = _open()
    cache.add(f"webauth:denied:{session_id}", 1, 600)

    with patch("api.utils.webauth._require_pending"):
        result = _submit(session_id)

    _error(result, DENIED, "WEBAUTH_DENIED")
    assert cache.get(f"webauth:payload:{session_id}") is None
    assert _poll(session_id, poll_secret) == ("denied", None)


def test_a_denial_that_races_an_approval_withdraws():
    session_id, poll_secret = _open()
    _submit(session_id)

    with patch("api.utils.webauth._require_pending"):
        result = _deny(session_id)

    _error(result, ALREADY_APPROVED, "WEBAUTH_ALREADY_APPROVED")
    assert cache.get(f"webauth:denied:{session_id}") is None
    assert _poll(session_id, poll_secret)[0] == "complete"


def test_a_request_with_both_marks_is_shown_as_pending():
    """Only while an approval and a denial are racing; one is about to go."""
    session_id, poll_secret = _open()
    cache.set(f"webauth:payload:{session_id}", wrapped_payload(), 60)
    cache.set(f"webauth:denied:{session_id}", 1, 60)

    assert _poll(session_id, poll_secret) == ("pending", None)


def test_submit_needs_a_signed_in_user():
    session_id, poll_secret = _open()

    result = _submit(session_id, user=SIGNED_OUT)

    assert result.errors[0].message == "Authentication required"
    assert _poll(session_id, poll_secret) == ("pending", None)


def test_submit_checks_sign_in_without_the_middleware_too():
    session_id, poll_secret = _open()
    request = SimpleNamespace(user=SIGNED_OUT, META={})

    result = schema.execute(
        SUBMIT,
        variable_values={"id": session_id, "payload": wrapped_payload(), "key": LINK_KEY},
        context_value=request,
    )
    denied = schema.execute(
        DENY, variable_values={"id": session_id, "key": LINK_KEY}, context_value=request
    )

    assert result.errors[0].message == "Authentication required"
    assert denied.errors[0].message == "Authentication required"
    assert _poll(session_id, poll_secret) == ("pending", None)


# -- the payload ---------------------------------------------------------------


@pytest.mark.parametrize(
    "payload",
    [
        {"pss": sealed()},
        {"pss": sealed(), "email": sealed("b")},
        {"pss": sealed(), "pinned": False},
        {"pss": sealed(), "pinned": True, "lifetime": 0},
        {"pss": sealed(), "lifetime": 60},
        {"pss": sealed(), "lifetime": 86400},
        {"pss": sealed(), "lifetime": 315360000},
        {"pss": sealed("A"), "email": sealed("F")},
        # The smallest there can be: the box of an empty value is its tag.
        {"pss": sealed(body=b"t" * 16)},
        {"pss": sealed(body=b"t" * 17)},
    ],
)
def test_a_payload_in_the_expected_form_is_accepted(payload):
    session_id, poll_secret = _open()

    assert _submit(session_id, json.dumps(payload)).errors is None
    assert json.loads(_poll(session_id, poll_secret)[1]) == payload


@pytest.mark.parametrize(
    "payload",
    [
        "",
        "not json",
        "[]",
        '"text"',
        "null",
        "12",
        "{}",
        json.dumps({"email": sealed()}),
        json.dumps({"pss": ""}),
        json.dumps({"pss": None}),
        json.dumps({"pss": 12}),
        json.dumps({"pss": [sealed()]}),
        json.dumps({"pss": "plain token"}),
        json.dumps({"pss": "pss_user:v1:abc"}),
        # How the earlier login sealed: to an X25519 key.
        json.dumps({"pss": "ph:v1:" + "a" * 64 + ":Zm9v"}),
        json.dumps({"pss": "ph:xw2:" + sealed()[len("ph:xw1:") :]}),
        json.dumps({"pss": "ph:xw1:"}),
        json.dumps({"pss": "ph:xw1:not base64!"}),
        json.dumps({"pss": sealed()[:-1]}),
        # One byte short of an X-Wing ciphertext, a nonce and a tag.
        json.dumps({"pss": "ph:xw1:" + base64.b64encode(b"a" * 1159).decode()}),
        json.dumps({"pss": sealed() + "\n"}),
        json.dumps({"pss": sealed() + ":more"}),
        json.dumps({"pss": " " + sealed()}),
        json.dumps({"pss": sealed(), "email": ""}),
        json.dumps({"pss": sealed(), "email": "nimish@example.com"}),
        json.dumps({"pss": sealed(), "pinned": "true"}),
        json.dumps({"pss": sealed(), "pinned": 1}),
        json.dumps({"pss": sealed(), "lifetime": 59}),
        json.dumps({"pss": sealed(), "lifetime": 1}),
        json.dumps({"pss": sealed(), "lifetime": -1}),
        json.dumps({"pss": sealed(), "lifetime": 315360001}),
        json.dumps({"pss": sealed(), "lifetime": 3600.0}),
        json.dumps({"pss": sealed(), "lifetime": "3600"}),
        json.dumps({"pss": sealed(), "lifetime": True}),
        json.dumps({"pss": sealed(), "token": "pss_user:v1:abc"}),
        json.dumps({"pss": sealed(), "linkKey": "ab" * 32}),
        json.dumps({"pss": sealed(), "status": "complete"}),
        '{"pss": "%s", "lifetime": NaN}' % sealed(),
        "[" * 3000 + "]" * 3000,
    ],
)
def test_a_payload_in_any_other_form_is_refused(payload):
    session_id, poll_secret = _open()

    _error(_submit(session_id, payload), PAYLOAD_NOT_VALID, "WEBAUTH_PAYLOAD_INVALID")

    assert _poll(session_id, poll_secret) == ("pending", None)
    # A refused payload does not use up the request.
    assert _submit(session_id).errors is None


def test_an_optional_field_given_as_null_is_left_out():
    """What a page sends when it has no email to seal, as for a service
    account or an Agent."""
    session_id, poll_secret = _open()
    payload = json.dumps(
        {"pss": sealed(), "email": None, "pinned": None, "lifetime": None}
    )

    assert _submit(session_id, payload).errors is None

    assert json.loads(_poll(session_id, poll_secret)[1]) == {"pss": sealed()}


def _payload_of_size(size):
    payload = {"pss": sealed(body=b"")}
    base = len(json.dumps(payload))
    # Three bytes of sealed value are four characters of base64.
    payload = {"pss": sealed(body=b"x" * (((size - base) // 4) * 3))}
    text = json.dumps(payload)
    return text + " " * (size - len(text))


def test_a_payload_of_8192_bytes_is_accepted():
    session_id, _ = _open()
    payload = _payload_of_size(8192)

    assert len(payload.encode()) == 8192
    assert _submit(session_id, payload).errors is None


def test_a_payload_over_8192_bytes_is_refused():
    session_id, _ = _open()
    payload = _payload_of_size(8193)

    assert len(payload.encode()) == 8193
    _error(_submit(session_id, payload), PAYLOAD_NOT_VALID, "WEBAUTH_PAYLOAD_INVALID")


def test_the_size_cap_counts_bytes_not_characters():
    session_id, _ = _open()
    payload = json.dumps({"pss": sealed()}) + " " * 4090

    assert len(payload) < 8192 < len(payload.encode())
    _error(_submit(session_id, payload), PAYLOAD_NOT_VALID, "WEBAUTH_PAYLOAD_INVALID")


def test_the_payload_is_written_out_again_before_it_is_kept():
    """Exactly the checked fields reach the CLI: no repeated keys, nothing
    hidden in the spacing."""
    session_id, poll_secret = _open()
    first, last = sealed("1"), sealed("2")
    payload = '\n{ "pss" : "%s",\t"pinned":true , "pss": "%s" }  ' % (first, last)

    assert _submit(session_id, payload).errors is None

    _, stored = _poll(session_id, poll_secret)
    assert stored == json.dumps({"pss": last, "pinned": True}, separators=(",", ":"))


# ---------------------------------------------------------------------------
# denyWebAuthSession
# ---------------------------------------------------------------------------


def test_a_denied_request_tells_the_cli():
    session_id, poll_secret = _open()

    result = _deny(session_id)

    assert result.errors is None
    assert result.data == {"denyWebAuthSession": {"ok": True}}
    assert _poll(session_id, poll_secret) == ("denied", None)


def test_a_request_can_be_denied_once():
    session_id, _ = _open()

    assert _deny(session_id).errors is None

    _error(_deny(session_id), DENIED, "WEBAUTH_DENIED")


def test_two_denials_at_once_keep_only_the_first():
    session_id, _ = _open()

    with patch("api.utils.webauth._require_pending"):
        assert _deny(session_id).errors is None
        late = _deny(session_id)

    _error(late, DENIED, "WEBAUTH_DENIED")


def test_an_approved_request_cannot_be_denied():
    session_id, poll_secret = _open()
    _submit(session_id)

    _error(_deny(session_id), ALREADY_APPROVED, "WEBAUTH_ALREADY_APPROVED")

    assert _poll(session_id, poll_secret)[0] == "complete"


def test_a_denial_lasts_as_long_as_the_request(clock):
    session_id, poll_secret = _open()
    clock.advance(100)

    _deny(session_id)

    assert _ttl(f"webauth:denied:{session_id}") == pytest.approx(500, abs=5)
    clock.advance(499)
    assert _poll(session_id, poll_secret) == ("denied", None)
    clock.advance(1)
    assert webauth.session_for_poll(session_id, poll_secret) is None


def test_deny_needs_a_signed_in_user():
    session_id, poll_secret = _open()

    result = _deny(session_id, user=SIGNED_OUT)

    assert result.errors[0].message == "Authentication required"
    assert _poll(session_id, poll_secret) == ("pending", None)


# ---------------------------------------------------------------------------
# Through the HTTP endpoint
# ---------------------------------------------------------------------------


def test_the_graphql_endpoint_refuses_a_signed_out_browser():
    from django.test import Client

    session_id, poll_secret = _open()

    for document, variables in (
        (SESSION_QUERY, {"id": session_id, "key": LINK_KEY}),
        (SUBMIT, {"id": session_id, "payload": wrapped_payload(), "key": LINK_KEY}),
        (DENY, {"id": session_id, "key": LINK_KEY}),
    ):
        response = Client().post(
            "/graphql/",
            data=json.dumps({"query": document, "variables": variables}),
            content_type="application/json",
        )
        assert response.status_code == 403
        assert b"webAuthSession" not in response.content

    assert _poll(session_id, poll_secret) == ("pending", None)


# ---------------------------------------------------------------------------
# webAuthLastOrganisationId
# ---------------------------------------------------------------------------

LAST_ORGANISATION = "query { webAuthLastOrganisationId }"


def _second_membership(account, suffix):
    """Another organisation the same user belongs to."""
    from api.models import Organisation, OrganisationMember, Role

    organisation = Organisation.objects.create(
        name=f"Last organisation {suffix}", identity_key="00" * 32
    )
    role = Role.objects.create(
        organisation=organisation, name="Owner", is_default=True, managed_key="owner"
    )
    member = OrganisationMember.objects.create(
        user=account.user, organisation=organisation, role=role
    )
    return organisation, member


def _made_at(model, token, when):
    # created_at is set on insert, so it is moved afterwards
    model.objects.filter(pk=token.pk).update(created_at=when)


def _ask(client, query):
    """Through the real endpoint, with the browser's session."""
    response = client.post(
        "/graphql/",
        data=json.dumps({"query": query, "variables": {}}),
        content_type="application/json",
    )
    assert response.status_code in (200, 400), response.content
    return response.json()


def _last_organisation(client):
    body = _ask(client, LAST_ORGANISATION)
    assert "errors" not in body, body
    return body["data"]["webAuthLastOrganisationId"]


def test_the_last_organisation_is_null_before_any_token_is_made(db):
    from tests.webauth_fixtures import make_member

    account = make_member("last-none")
    client = Client()
    client.force_login(account.user)

    assert _last_organisation(client) is None


def test_the_last_organisation_is_where_the_newest_token_of_any_kind_was_made(db):
    from datetime import timedelta

    from django.utils import timezone

    from api.models import ServiceAccount, ServiceAccountToken, UserToken
    from tests.webauth_fixtures import make_member

    account = make_member("last-newest")
    other, other_member = _second_membership(account, "newest")
    client = Client()
    client.force_login(account.user)
    now = timezone.now()

    personal = UserToken.objects.create(
        user=account.member,
        name="laptop",
        identity_key="bb" * 32,
        token="a1" * 32,
        wrapped_key_share="cc" * 32,
    )
    _made_at(UserToken, personal, now - timedelta(days=2))
    assert _last_organisation(client) == str(account.organisation.id)

    service_account = ServiceAccount.objects.create(
        organisation=other, name="deploy bot", role=other_member.role
    )
    newer = ServiceAccountToken.objects.create(
        service_account=service_account,
        name="ci",
        identity_key="bb" * 32,
        token="a2" * 32,
        wrapped_key_share="cc" * 32,
        created_by=other_member,
    )
    _made_at(ServiceAccountToken, newer, now - timedelta(days=1))
    assert _last_organisation(client) == str(other.id)

    newest = UserToken.objects.create(
        user=account.member,
        name="desktop",
        identity_key="bb" * 32,
        token="a3" * 32,
        wrapped_key_share="cc" * 32,
    )
    _made_at(UserToken, newest, now)
    assert _last_organisation(client) == str(account.organisation.id)


def test_the_last_organisation_counts_an_agent_token(db):
    from tests.api.agents.test_runtime_authorization import _runtime

    runtime = _runtime("last-agent", ["read"])
    client = Client()
    client.force_login(runtime["member"].user)

    assert _last_organisation(client) == str(runtime["organisation"].id)


def test_the_last_organisation_is_only_ever_the_callers_own(db):
    from api.models import UserToken
    from tests.webauth_fixtures import make_member

    account = make_member("last-own")
    stranger = make_member("last-stranger")
    UserToken.objects.create(
        user=stranger.member,
        name="theirs",
        identity_key="bb" * 32,
        token="b1" * 32,
        wrapped_key_share="cc" * 32,
    )
    client = Client()
    client.force_login(account.user)

    assert _last_organisation(client) is None


def test_a_membership_that_was_removed_is_not_the_last_organisation(db):
    from django.utils import timezone

    from api.models import OrganisationMember, UserToken
    from tests.webauth_fixtures import make_member

    account = make_member("last-removed")
    other, other_member = _second_membership(account, "removed")
    UserToken.objects.create(
        user=other_member,
        name="laptop",
        identity_key="bb" * 32,
        token="c1" * 32,
        wrapped_key_share="cc" * 32,
    )
    client = Client()
    client.force_login(account.user)
    assert _last_organisation(client) == str(other.id)

    OrganisationMember.objects.filter(pk=other_member.pk).update(deleted_at=timezone.now())

    assert _last_organisation(client) is None


def test_the_last_organisation_needs_a_signed_in_user(db):
    # The endpoint turns a signed-out browser away before any resolver runs
    response = Client().post(
        "/graphql/",
        data=json.dumps({"query": LAST_ORGANISATION, "variables": {}}),
        content_type="application/json",
    )
    assert response.status_code in (401, 403), response.content

    # And the resolver refuses by itself, for a caller that reaches it
    result = _execute(LAST_ORGANISATION, user=SIGNED_OUT)
    assert [str(error.message) for error in result.errors] == ["Authentication required"]
