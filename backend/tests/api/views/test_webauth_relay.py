"""The three anonymous endpoints the Phase CLI uses for a relayed login.

None of these tests may use the database: opening, polling and finishing a
login request touch the cache only. No test here carries the `django_db`
mark, so any query fails the test.
"""

import hashlib
import json
import logging
import time
import unicodedata
from datetime import datetime
from unittest.mock import patch

import pytest
from django.core.cache import cache
from django.test import Client, override_settings

from api.utils import webauth
from tests.webauth_fixtures import (
    POLL_SECRET_HEADER,
    LINK_KEY,
    SESSION_KEY,
    VECTOR_BINDING_DEVICE_NAME,
    VECTOR_BINDING_ISSUED_AT,
    VECTOR_BINDING_MESSAGE_SHA256,
    VECTOR_LINK_KEY,
    VECTOR_SESSION_ID,
    VECTOR_SESSION_KEY,
    VECTOR_VERIFICATION_CODE,
    DeviceKey,
    b64url,
    client_body,
    open_body,
    wrapped_payload,
)

OPEN = "/webauth/v2/"
NOT_FOUND = {"error": "Login request not found."}


class Clock:
    """The time the login request code sees. Starts early in a rate-limit
    window so a test never straddles two of them by accident."""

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


@pytest.fixture
def client():
    return Client()


@pytest.fixture
def device():
    return DeviceKey()


def _post(client, body, path=OPEN, **extra):
    data = body if isinstance(body, (str, bytes)) else json.dumps(body)
    extra.setdefault("content_type", "application/json")
    if not data:
        # The test client leaves the header off an empty body.
        extra.setdefault("CONTENT_TYPE", extra["content_type"])
    return client.post(path, data=data, **extra)


def _open(client, body=None, **extra):
    response = _post(client, open_body() if body is None else body, **extra)
    assert response.status_code == 201, response.content
    return response.json()


def _poll(client, session_id, secret=None, **extra):
    if secret is not None:
        extra[POLL_SECRET_HEADER] = secret
    return client.get(f"{OPEN}{session_id}/", **extra)


def _complete(client, session_id, secret=None, **extra):
    if secret is not None:
        extra[POLL_SECRET_HEADER] = secret
    return client.post(f"{OPEN}{session_id}/complete/", **extra)


def _stored(prefix):
    """The cache keys under `prefix`, read from the in-memory test cache."""
    marker = f":{prefix}"
    return sorted(key.split(":", 2)[2] for key in cache._cache if marker in key)


def _session(session_id):
    return cache.get(f"webauth:session:{session_id}")


# ---------------------------------------------------------------------------
# Opening a request
# ---------------------------------------------------------------------------


def test_open_returns_the_id_the_secret_and_the_expiry(client, clock, device):
    response = _post(client, open_body(device), REMOTE_ADDR="203.0.113.7")

    assert response.status_code == 201
    body = response.json()
    assert set(body) == {"sessionId", "pollSecret", "expiresAt", "pollInterval"}
    assert webauth.SESSION_ID_RE.fullmatch(body["sessionId"])
    assert len(body["sessionId"]) == 22
    assert webauth.POLL_SECRET_RE.fullmatch(body["pollSecret"])
    assert body["pollInterval"] == 2
    expires_at = datetime.fromisoformat(body["expiresAt"])
    assert expires_at.utcoffset().total_seconds() == 0
    assert expires_at.timestamp() == pytest.approx(clock.now + 600)


def test_open_stores_the_validated_fields(client, clock, device):
    body = _open(client, open_body(device), REMOTE_ADDR="203.0.113.7")

    stored = _session(body["sessionId"])
    assert stored["id"] == body["sessionId"]
    assert stored["publicKey"] == SESSION_KEY
    assert stored["linkKey"] == LINK_KEY
    assert stored["requestedType"] == "personal"
    assert stored["tokenName"] == "nimish@Nimishs-MacBook-Pro"
    assert stored["requestedLifetime"] == 2592000
    assert stored["client"] == client_body()
    assert stored["device"] == {
        "name": "Nimish's MacBook Pro",
        "keyKind": "secure_enclave",
        "publicKey": device.public_hex,
    }
    assert stored["ipAddress"] == "203.0.113.7"
    assert stored["createdAt"] == clock.now
    assert stored["expiresAt"] == clock.now + 600


def test_the_poll_secret_is_stored_only_as_its_blake2b_digest(client):
    body = _open(client)

    stored = _session(body["sessionId"])
    digest = hashlib.blake2b(body["pollSecret"].encode(), digest_size=32).hexdigest()
    assert stored["pollSecretDigest"] == digest
    assert body["pollSecret"] not in repr(stored)


def test_the_request_lives_ten_minutes_in_the_cache(client):
    body = _open(client)

    expires = cache._expire_info[cache.make_key(f"webauth:session:{body['sessionId']}")]
    assert expires == pytest.approx(time.time() + 600, abs=5)


def test_a_minimal_request_needs_only_the_session_key(client):
    body = _open(client, {"publicKey": SESSION_KEY})

    stored = _session(body["sessionId"])
    assert stored["requestedType"] is None
    assert stored["tokenName"] is None
    assert stored["requestedLifetime"] is None
    assert stored["device"] is None
    assert set(stored["client"]) == set(client_body())
    assert all(value is None for value in stored["client"].values())


def test_null_means_absent_for_optional_fields(client):
    body = _open(
        client,
        {
            "publicKey": SESSION_KEY,
            "requestedType": None,
            "tokenName": None,
            "requestedLifetime": None,
            "client": None,
            "device": None,
        },
    )

    stored = _session(body["sessionId"])
    assert stored["requestedType"] is None
    assert stored["device"] is None


def test_open_works_under_the_service_prefix(client):
    response = _post(client, open_body(), path="/service/webauth/v2/")

    assert response.status_code == 201
    session_id = response.json()["sessionId"]
    polled = client.get(
        f"/service/webauth/v2/{session_id}/",
        **{POLL_SECRET_HEADER: response.json()["pollSecret"]},
    )
    assert polled.status_code == 200


def test_no_csrf_token_session_or_cookie_is_involved(device):
    strict = Client(enforce_csrf_checks=True)

    opened = _post(strict, open_body(device))
    assert opened.status_code == 201
    body = opened.json()
    polled = _poll(strict, body["sessionId"], body["pollSecret"])
    completed = _complete(strict, body["sessionId"], body["pollSecret"])

    for response in (opened, polled, completed):
        assert response.status_code in (200, 201)
        assert not response.cookies
        assert "Set-Cookie" not in response
        assert response["Cache-Control"] == "no-store"


def test_the_views_have_no_authentication_and_are_csrf_exempt():
    from django.urls import resolve

    for path in (OPEN, f"{OPEN}abc/", f"{OPEN}abc/complete/"):
        view = resolve(path).func
        assert view.csrf_exempt is True
        # Plain views: no REST framework authentication or permission layer.
        assert not hasattr(view, "cls")
        assert not hasattr(view.view_class, "authentication_classes")


@pytest.mark.parametrize("method", ["get", "put", "delete", "patch"])
def test_other_methods_on_open_are_refused(client, method):
    response = getattr(client, method)(OPEN)

    assert response.status_code == 405
    assert response["Allow"] == "POST, OPTIONS"
    assert _stored("webauth:session:") == []


# -- 1. content type and size ------------------------------------------------


@pytest.mark.parametrize(
    "content_type",
    [
        "text/plain",
        "application/x-www-form-urlencoded",
        "application/jsonx",
        "text/json",
        "",
    ],
)
def test_a_body_that_is_not_declared_as_json_is_refused(client, content_type):
    response = client.post(OPEN, data=json.dumps(open_body()), content_type=content_type)

    assert response.status_code == 415
    assert response.json() == {"error": "Send the request as application/json."}
    assert _stored("webauth:") == []


def test_json_with_a_charset_is_accepted(client):
    response = _post(client, open_body(), content_type="application/json; charset=utf-8")

    assert response.status_code == 201


def _padded(size):
    """A valid open request of exactly `size` bytes; the padding is in a field
    the backend does not read."""
    body = open_body()
    body["padding"] = ""
    body["padding"] = "x" * (size - len(json.dumps(body)))
    data = json.dumps(body)
    assert len(data) == size
    return data


def test_a_body_at_the_size_cap_is_accepted(client):
    response = _post(client, _padded(8192))

    assert response.status_code == 201


def test_a_body_over_the_size_cap_is_refused(client):
    response = _post(client, _padded(8193))

    assert response.status_code == 413
    assert response.json() == {"error": "The request body can be at most 8192 bytes."}
    assert _stored("webauth:") == []


def test_the_size_is_refused_from_the_declared_length_before_reading(client):
    """A small body that declares a large length is refused all the same, and
    the body is never read."""
    with patch(
        "django.core.handlers.wsgi.WSGIRequest.body",
        new_callable=lambda: property(
            lambda self: pytest.fail("the body was read")
        ),
    ):
        response = _post(client, open_body(), CONTENT_LENGTH="9000")

    assert response.status_code == 413
    assert _stored("webauth:") == []


def test_the_size_check_comes_before_the_rate_limit(client):
    _post(client, _padded(8193))

    assert _stored("webauth:rate:") == []


def test_the_content_type_check_comes_before_the_size_check(client):
    response = client.post(OPEN, data=_padded(5000), content_type="text/plain")

    assert response.status_code == 415


# -- 3. shape ----------------------------------------------------------------


@pytest.mark.parametrize(
    "body",
    ["", "not json", "[1, 2]", '"text"', "12", "null", "{", b"\xff\xfe\x00"],
)
def test_a_body_that_is_not_a_json_object_is_refused(client, body):
    response = _post(client, body)

    assert response.status_code == 400
    assert _stored("webauth:session:") == []


def test_deeply_nested_json_is_refused_not_an_error(client):
    response = _post(client, "[" * 2000 + "]" * 2000)

    assert response.status_code == 400


@pytest.mark.parametrize(
    "public_key",
    [
        None,
        "",
        "ab" * 1215,
        "ab" * 1217,
        "AB" * 1216,
        "zz" * 1216,
        "ab" * 1215 + "a\n",
        " " + "ab" * 1216,
        # The earlier login's key: an X25519 key.
        "ab" * 32,
        12,
        ["ab" * 1216],
    ],
)
def test_the_session_key_must_have_the_shape_of_an_xwing_public_key(client, public_key):
    body = open_body()
    if public_key is None:
        del body["publicKey"]
    else:
        body["publicKey"] = public_key

    response = _post(client, body)

    assert response.status_code == 400
    assert response.json() == {
        "error": "publicKey must be an X-Wing public key: 2432 lowercase hex "
        "characters."
    }
    assert _stored("webauth:session:") == []


@pytest.mark.parametrize("requested_type", ["personal", "service_account", "agent"])
def test_each_kind_of_token_can_be_asked_for(client, requested_type):
    body = _open(client, open_body(requestedType=requested_type))

    assert _session(body["sessionId"])["requestedType"] == requested_type


@pytest.mark.parametrize(
    "requested_type", ["service-account", "Personal", "", "user", 1, True, ["agent"]]
)
def test_an_unknown_kind_of_token_is_refused(client, requested_type):
    response = _post(client, open_body(requestedType=requested_type))

    assert response.status_code == 400
    assert "requestedType" in response.json()["error"]


@pytest.mark.parametrize("lifetime", [60, 61, 86400, 315360000])
def test_a_lifetime_in_range_is_kept(client, lifetime):
    body = _open(client, open_body(requestedLifetime=lifetime))

    assert _session(body["sessionId"])["requestedLifetime"] == lifetime


@pytest.mark.parametrize(
    "lifetime", [0, 59, -60, 315360001, 60.0, 3600.5, "3600", True, False, [60], {}]
)
def test_a_lifetime_out_of_range_or_not_a_whole_number_is_refused(client, lifetime):
    response = _post(client, open_body(requestedLifetime=lifetime))

    assert response.status_code == 400
    assert response.json() == {
        "error": "requestedLifetime must be a whole number of seconds from 60 to "
        "315360000."
    }


TEXT_CAPS = [
    ("tokenName", None, 64),
    ("cliVersion", "client", 32),
    ("os", "client", 32),
    ("modelId", "client", 32),
    ("terminal", "client", 32),
    ("aiTool", "client", 32),
    ("osVersion", "client", 64),
    ("model", "client", 64),
    ("chip", "client", 64),
    ("user", "client", 64),
    ("arch", "client", 16),
    ("hostname", "client", 128),
]


def _with_text(field, parent, value, device=None):
    body = open_body(device)
    target = body if parent is None else body[parent]
    target[field] = value
    return body


@pytest.mark.parametrize("field,parent,cap", TEXT_CAPS)
def test_text_at_its_cap_is_kept(client, field, parent, cap):
    value = "é" * cap
    body = _open(client, _with_text(field, parent, value))

    stored = _session(body["sessionId"])
    assert (stored if parent is None else stored[parent])[field] == value


@pytest.mark.parametrize("field,parent,cap", TEXT_CAPS)
def test_text_over_its_cap_is_refused(client, field, parent, cap):
    response = _post(client, _with_text(field, parent, "x" * (cap + 1)))

    label = field if parent is None else f"{parent}.{field}"
    assert response.status_code == 400
    assert response.json() == {"error": f"{label} can be at most {cap} characters."}
    assert _stored("webauth:session:") == []


@pytest.mark.parametrize("field,parent,cap", TEXT_CAPS)
@pytest.mark.parametrize("value", [12, 1.5, True, ["x"], {"x": "y"}])
def test_text_of_the_wrong_type_is_refused(client, field, parent, cap, value):
    response = _post(client, _with_text(field, parent, value))

    label = field if parent is None else f"{parent}.{field}"
    assert response.status_code == 400
    assert response.json() == {"error": f"{label} must be text."}


def test_the_device_name_cap(client, device):
    body = open_body(device, device_fields={"name": "n" * 64})
    assert _post(client, body).status_code == 201

    response = _post(client, open_body(device, device_fields={"name": "n" * 65}))
    assert response.status_code == 400
    assert response.json() == {"error": "device.name can be at most 64 characters."}


@pytest.mark.parametrize(
    "kind", ["laptop", "desktop", "server", "vm", "container", "unknown"]
)
def test_each_kind_of_machine_is_kept(client, kind):
    body = _open(client, open_body(client=client_body(kind=kind)))

    assert _session(body["sessionId"])["client"]["kind"] == kind


@pytest.mark.parametrize("kind", ["phone", "Laptop", "", "x" * 17, 3])
def test_an_unknown_kind_of_machine_is_refused(client, kind):
    response = _post(client, open_body(client=client_body(kind=kind)))

    assert response.status_code == 400
    assert "client.kind" in response.json()["error"]


@pytest.mark.parametrize("flag", ["ssh", "container", "ci"])
@pytest.mark.parametrize("value", ["true", 1, 0, "", [], {}])
def test_a_flag_that_is_not_a_boolean_is_refused(client, flag, value):
    response = _post(client, open_body(client=client_body(**{flag: value})))

    assert response.status_code == 400
    assert response.json() == {"error": f"client.{flag} must be true or false."}


@pytest.mark.parametrize("flag", ["ssh", "container", "ci"])
def test_flags_are_kept_as_booleans(client, flag):
    body = _open(client, open_body(client=client_body(**{flag: True})))

    assert _session(body["sessionId"])["client"][flag] is True


@pytest.mark.parametrize("value", ["text", 12, ["a"], True])
def test_client_and_device_must_be_objects(client, value):
    assert _post(client, open_body(client=value)).status_code == 400
    assert _post(client, open_body(device=value)).status_code == 400
    assert _stored("webauth:session:") == []


def test_fields_that_are_not_on_the_list_are_dropped(client, device):
    body = open_body(device)
    body["isAdmin"] = True
    body["status"] = "complete"
    body["ipAddress"] = "10.0.0.1"
    body["pollSecretDigest"] = "0" * 64
    body["expiresAt"] = 9999999999
    # The link key is worked out from the key, never taken from the caller.
    body["linkKey"] = "0" * 64
    body["client"]["serialNumber"] = "C02XXXXXXX"
    body["client"]["macAddress"] = "aa:bb:cc:dd:ee:ff"
    body["device"]["attested"] = True

    opened = _open(client, body, REMOTE_ADDR="203.0.113.9")

    stored = _session(opened["sessionId"])
    assert set(stored) == {
        "id",
        "publicKey",
        "linkKey",
        "requestedType",
        "tokenName",
        "requestedLifetime",
        "client",
        "device",
        "ipAddress",
        "pollSecretDigest",
        "createdAt",
        "expiresAt",
    }
    assert stored["linkKey"] == LINK_KEY
    assert set(stored["client"]) == set(client_body())
    assert set(stored["device"]) == {"name", "keyKind", "publicKey"}
    assert stored["ipAddress"] == "203.0.113.9"
    assert stored["pollSecretDigest"] != "0" * 64
    assert "C02XXXXXXX" not in repr(stored)
    assert _poll(client, opened["sessionId"], opened["pollSecret"]).json() == {
        "status": "pending",
        "wrappedPayload": None,
    }


CLEANED_TEXT = [
    ("  build box  ", "build box"),
    ("build\x00box", "buildbox"),
    ("build\tbox\r\n", "buildbox"),
    ("build\x1b[31mbox", "build[31mbox"),
    ("build\x7fbox\x85", "buildbox"),
    # Direction marks, embeddings, overrides and isolates.
    ("‮gnp.exe‬", "gnp.exe"),
    ("a‎b‏c؜d", "abcd"),
    ("a‪b‫c‭d", "abcd"),
    ("a⁦b⁧c⁨d⁩e", "abcde"),
    # Zero-width characters.
    ("pay​pal", "paypal"),
    ("a‌b‍c⁠d﻿e", "abcde"),
    ("soft­hyphen", "softhyphen"),
    # Line and paragraph separators.
    ("one two three", "onetwothree"),
    # Ordinary text in any script is left alone.
    ("Zoë's Mac — 工作站 🖥", "Zoë's Mac — 工作站 🖥"),
    ("​ ​", ""),
]


@pytest.mark.parametrize("raw,cleaned", CLEANED_TEXT)
def test_text_is_cleaned_before_it_is_stored(client, raw, cleaned):
    body = open_body(tokenName=raw)
    body["client"]["hostname"] = raw
    body["client"]["user"] = raw

    opened = _open(client, body)

    stored = _session(opened["sessionId"])
    assert stored["tokenName"] == (cleaned or None)
    assert stored["client"]["hostname"] == cleaned
    assert stored["client"]["user"] == cleaned


@pytest.mark.parametrize(
    "raw,cleaned",
    [
        (raw, cleaned)
        for raw, cleaned in CLEANED_TEXT
        if cleaned and not any(unicodedata.category(ch) == "Cc" for ch in raw)
    ],
)
def test_a_signed_device_name_is_cleaned_before_it_is_stored(
    client, device, raw, cleaned
):
    opened = _open(client, open_body(device, device_fields={"name": raw}))

    assert _session(opened["sessionId"])["device"]["name"] == cleaned


def test_a_lone_surrogate_is_removed_not_an_error(client):
    opened = _open(client, '{"publicKey": "%s", "tokenName": "a\\ud800b"}' % SESSION_KEY)

    assert _session(opened["sessionId"])["tokenName"] == "ab"


def test_the_cap_applies_to_the_cleaned_text(client):
    opened = _open(client, open_body(tokenName=" " + "n" * 64 + "​\n"))

    assert _session(opened["sessionId"])["tokenName"] == "n" * 64


# -- device ------------------------------------------------------------------


@pytest.mark.parametrize("missing", ["name", "keyKind", "publicKey", "signature"])
def test_a_device_needs_all_four_fields(client, device, missing):
    body = open_body(device)
    del body["device"][missing]

    response = _post(client, body)

    assert response.status_code == 400
    assert f"device.{missing}" in response.json()["error"]
    assert _stored("webauth:session:") == []


@pytest.mark.parametrize("name", ["", "   ", "​", None])
def test_a_device_needs_a_name(client, device, name):
    body = open_body(device)
    body["device"]["name"] = name

    response = _post(client, body)

    assert response.status_code == 400
    assert response.json() == {"error": "device.name is required."}


@pytest.mark.parametrize("key_kind", ["secure_enclave", "software"])
def test_both_kinds_of_device_key_are_kept(client, device, key_kind):
    opened = _open(client, open_body(device, device_fields={"keyKind": key_kind}))

    assert _session(opened["sessionId"])["device"]["keyKind"] == key_kind


@pytest.mark.parametrize("key_kind", ["tpm", "Secure_Enclave", "", 1, None, ["software"]])
def test_an_unknown_kind_of_device_key_is_refused(client, device, key_kind):
    body = open_body(device)
    body["device"]["keyKind"] = key_kind

    response = _post(client, body)

    assert response.status_code == 400
    assert "device.keyKind" in response.json()["error"]


def _bad_public_keys(device):
    point = device.public_hex
    return {
        "upper case": point.upper(),
        "too short": point[:-2],
        "too long": point + "00",
        "compressed": "02" + point[2:66],
        "hybrid prefix": "06" + point[2:],
        "not on the curve": point[:-2] + ("00" if point[-2:] != "00" else "01"),
        "the point at infinity": "04" + "00" * 64,
        "not hex": "04" + "zz" * 64,
        "not text": 4,
    }


@pytest.mark.parametrize("case", list(_bad_public_keys(DeviceKey())))
def test_the_device_key_must_be_a_p256_point(client, device, case):
    body = open_body(device)
    body["device"]["publicKey"] = _bad_public_keys(device)[case]

    response = _post(client, body)

    assert response.status_code == 400
    assert response.json() == {
        "error": "device.publicKey must be a P-256 public key: 130 lowercase hex "
        "characters, uncompressed."
    }
    assert _stored("webauth:session:") == []


@pytest.mark.parametrize(
    "change",
    [
        lambda s: s[:-1],
        lambda s: s + "A",
        lambda s: s + "==",
        lambda s: s[:-1] + "+",
        lambda s: s[:-1] + "/",
        lambda s: "",
        lambda s: 86,
    ],
)
def test_the_device_signature_must_be_86_base64url_characters(client, device, change):
    body = open_body(device)
    body["device"]["signature"] = change(body["device"]["signature"])

    response = _post(client, body)

    assert response.status_code == 400
    assert response.json() == {
        "error": "device.signature must be 86 base64url characters without padding."
    }


def _signed_by_another_key(device, body):
    body["device"]["signature"] = DeviceKey().binding_signature(SESSION_KEY)


def _signed_for_another_session(device, body):
    body["device"]["signature"] = device.binding_signature("cd" * 32)


def _signed_without_the_prefix(device, body):
    body["device"]["signature"] = b64url(device.sign_raw(SESSION_KEY.encode()))


def _signed_with_the_first_version(device, body):
    message = ("phase-webauth-device-v1\n" + SESSION_KEY).encode()
    body["device"]["signature"] = b64url(device.sign_raw(message))


def _flipped(device, body):
    signature = body["device"]["signature"]
    body["device"]["signature"] = ("B" if signature[0] != "B" else "C") + signature[1:]


def _zeroed(device, body):
    body["device"]["signature"] = "A" * 86


def _der_instead_of_raw(device, body):
    message = webauth.device_binding_message(
        SESSION_KEY,
        body["device"]["issuedAt"],
        body["device"]["keyKind"],
        body["client"],
        body["device"]["name"],
    )
    der = device.sign_der(message)
    body["device"]["signature"] = b64url(der)[:86].ljust(86, "A")


def _key_swapped(device, body):
    # A valid signature, but the request names someone else's device key.
    body["device"]["publicKey"] = DeviceKey().public_hex


def _renamed(device, body):
    body["device"]["name"] = "Build server"


def _key_kind_raised(device, body):
    body["device"]["keyKind"] = "software"
    body["device"]["signature"] = device.sign_binding(
        SESSION_KEY, body["device"], body["client"]
    )
    body["device"]["keyKind"] = "secure_enclave"


def _issued_later(device, body):
    body["device"]["issuedAt"] += 1


def _client_changed(field, value):
    def change(device, body):
        if value is None:
            del body["client"][field]
        else:
            body["client"][field] = value

    change.__name__ = f"_client_{field}_changed"
    return change


def _text_moved_between_lines(device, body):
    # The same characters with one line break in another place.
    body["client"]["model"] = "MacBook Pro Apple"
    body["client"]["chip"] = "M3 Max"


@pytest.mark.parametrize(
    "tamper",
    [
        _signed_by_another_key,
        _signed_for_another_session,
        _signed_without_the_prefix,
        _flipped,
        _zeroed,
        _der_instead_of_raw,
        _key_swapped,
        _signed_with_the_first_version,
        _renamed,
        _key_kind_raised,
        _issued_later,
        _client_changed("kind", "server"),
        _client_changed("os", "Linux"),
        _client_changed("osVersion", "26.0"),
        _client_changed("model", "Mac Studio"),
        _client_changed("chip", None),
        _text_moved_between_lines,
    ],
    ids=lambda tamper: tamper.__name__.strip("_"),
)
def test_a_device_signature_that_does_not_verify_stores_nothing(client, device, tamper):
    body = open_body(device)
    tamper(device, body)

    response = _post(client, body)

    assert response.status_code == 400
    assert response.json() == {
        "error": "device.signature does not match this login request."
    }
    assert _stored("webauth:session:") == []
    assert _stored("webauth:opens:") == []


def test_the_shared_test_vector(client):
    """The device key signs these lines joined with "\\n", as the CLI sent
    them. The digest is the one the CLI tests against."""
    client_fields = {
        "kind": "laptop",
        "os": "macOS",
        "osVersion": "27.2.1",
        "model": "MacBook Pro",
        "chip": "Apple M3 Max",
    }
    message = webauth.device_binding_message(
        VECTOR_SESSION_KEY,
        VECTOR_BINDING_ISSUED_AT,
        "secure_enclave",
        client_fields,
        VECTOR_BINDING_DEVICE_NAME,
    )

    lines = [
        "phase-webauth-device-v2",
        VECTOR_SESSION_KEY,
        "1765800000",
        "secure_enclave",
        "laptop",
        "macOS",
        "27.2.1",
        "MacBook Pro",
        "Apple M3 Max",
        "Nimish\u2019s MacBook Pro",
    ]
    assert message == "\n".join(lines).encode("utf-8")
    assert hashlib.sha256(message).hexdigest() == VECTOR_BINDING_MESSAGE_SHA256
    # The link key is the key's BLAKE2b-256 hash, as libsodium works it out in
    # the browser.
    assert webauth.link_key_for(VECTOR_SESSION_KEY) == VECTOR_LINK_KEY
    # The code people compare is made by the CLI and the page, never here. It
    # is checked only so this file's vector stays the shared one.
    code = hashlib.blake2b(
        b"phase-webauth-code-v2\n"
        + VECTOR_SESSION_ID.encode()
        + bytes.fromhex(VECTOR_LINK_KEY),
        digest_size=32,
    ).digest()
    code = code[:4].hex().upper()
    assert f"{code[:4]}-{code[4:]}" == VECTOR_VERIFICATION_CODE

    device = DeviceKey()
    opened = _open(client, open_body(device, session_key=VECTOR_SESSION_KEY))
    stored = _session(opened["sessionId"])
    assert stored["publicKey"] == VECTOR_SESSION_KEY
    assert stored["linkKey"] == VECTOR_LINK_KEY


def test_an_absent_client_field_signs_as_empty_text():
    absent = webauth.device_binding_message(SESSION_KEY, 1, "software", {}, "box")
    empty = webauth.device_binding_message(
        SESSION_KEY, 1, "software", {"kind": "", "chip": None}, "box"
    )

    assert absent == empty
    assert absent.split(b"\n")[4:9] == [b""] * 5


@pytest.mark.parametrize("offset", [-300, 0, 300])
def test_the_device_key_may_sign_up_to_five_minutes_from_the_console_clock(
    client, clock, device, offset
):
    body = open_body(device, device_fields={"issuedAt": int(clock.now) + offset})

    assert _post(client, body).status_code == 201


@pytest.mark.parametrize("offset", [-301, 301, -30 * 86400])
def test_a_device_signature_from_another_time_is_refused(client, clock, device, offset):
    body = open_body(device, device_fields={"issuedAt": int(clock.now) + offset})

    response = _post(client, body)

    assert response.status_code == 400
    assert response.json() == {
        "error": "device.issuedAt is more than 5 minutes from the Console's "
        "clock. Check this machine's clock, then run `phase auth` again."
    }
    assert _stored("webauth:session:") == []


def test_an_open_request_sent_again_a_month_later_is_refused(client, clock, device):
    body = open_body(device)
    assert _post(client, body).status_code == 201
    cache.clear()
    clock.advance(30 * 86400)

    response = _post(client, body)

    assert response.status_code == 400
    assert "device.issuedAt" in response.json()["error"]
    assert _stored("webauth:session:") == []


@pytest.mark.parametrize(
    "issued_at", ["1765800000", 1765800000.0, 1765800000.5, True, None, [1], 10**400]
)
def test_the_device_time_must_be_whole_seconds(client, device, issued_at):
    body = open_body(device)
    body["device"]["issuedAt"] = issued_at

    response = _post(client, body)

    assert response.status_code == 400
    if isinstance(issued_at, int) and not isinstance(issued_at, bool):
        assert "more than 5 minutes" in response.json()["error"]
    else:
        assert response.json() == {
            "error": "device.issuedAt must be a whole number of seconds since 1970 "
            "(Unix time)."
        }


def test_the_device_time_is_required(client, device):
    body = open_body(device)
    del body["device"]["issuedAt"]

    response = _post(client, body)

    assert response.status_code == 400
    assert response.json() == {
        "error": "device.issuedAt must be a whole number of seconds since 1970 "
        "(Unix time)."
    }


@pytest.mark.parametrize(
    "where,field,value",
    [
        ("device", "name", "Nimish's\nMacBook Pro"),
        ("device", "name", "Nimish's MacBook Pro\x00"),
        ("device", "name", "Nimish's MacBook Pro\ud800"),
        ("client", "kind", "laptop\n"),
        ("client", "os", "macOS\r"),
        ("client", "osVersion", "27.2.1\nApple M3 Max"),
        ("client", "model", "MacBook\tPro"),
        ("client", "chip", "Apple M3 Max\x85"),
    ],
)
def test_signed_text_with_a_control_character_is_refused(
    client, device, where, field, value
):
    body = open_body(device)
    body[where][field] = value
    # Signed over the text as sent, so only the control character is wrong.
    body["device"]["signature"] = device.sign_binding(
        SESSION_KEY, body["device"], body["client"]
    )

    response = _post(client, body)

    assert response.status_code == 400
    assert response.json() == {
        "error": f"{where}.{field} cannot contain control characters."
    }
    assert _stored("webauth:session:") == []


def test_unsigned_client_text_may_hold_control_characters(client, device):
    body = open_body(device)
    body["client"]["hostname"] = "build\nbox"
    body["client"]["terminal"] = "iTerm\x00"

    opened = _open(client, body)

    stored = _session(opened["sessionId"])["client"]
    assert (stored["hostname"], stored["terminal"]) == ("buildbox", "iTerm")


# -- 2. per-address limit ------------------------------------------------------


def _retry_after(response, clock):
    retry_after = int(response["Retry-After"])
    assert str(retry_after) == response["Retry-After"]
    assert retry_after == 60 - int(clock.now % 60)
    assert response.json() == {
        "error": f"Too many requests. Try again in {retry_after} seconds."
    }
    return retry_after


def test_one_address_can_open_sixty_requests_a_minute(client, clock):
    for _ in range(60):
        assert _post(client, open_body(), REMOTE_ADDR="198.51.100.1").status_code == 201

    refused = _post(client, open_body(), REMOTE_ADDR="198.51.100.1")

    assert refused.status_code == 429
    assert _retry_after(refused, clock) == 55
    assert len(_stored("webauth:session:")) == 60


def test_the_limit_is_per_address(client):
    for _ in range(60):
        _post(client, open_body(), REMOTE_ADDR="198.51.100.1")
    assert _post(client, open_body(), REMOTE_ADDR="198.51.100.1").status_code == 429

    assert _post(client, open_body(), REMOTE_ADDR="198.51.100.2").status_code == 201


def test_the_limit_resets_with_the_next_minute(client, clock):
    for _ in range(61):
        refused = _post(client, open_body(), REMOTE_ADDR="198.51.100.1")
    assert refused.status_code == 429

    clock.advance(int(refused["Retry-After"]))

    assert _post(client, open_body(), REMOTE_ADDR="198.51.100.1").status_code == 201


def test_the_retry_after_is_the_time_left_in_the_minute(client, clock):
    for _ in range(60):
        _post(client, open_body(), REMOTE_ADDR="198.51.100.1")
    clock.advance(42.5)

    refused = _post(client, open_body(), REMOTE_ADDR="198.51.100.1")

    assert refused.status_code == 429
    assert refused["Retry-After"] == "13"


def test_requests_that_fail_validation_count_against_the_address(client):
    """The limit is step 2, before the body is parsed: a flood of bad requests
    is limited like any other, and the refusal comes before the 400."""
    for _ in range(60):
        assert _post(client, {"publicKey": "bad"}, REMOTE_ADDR="198.51.100.3").status_code == 400

    assert _post(client, {"publicKey": "bad"}, REMOTE_ADDR="198.51.100.3").status_code == 429
    assert _post(client, open_body(), REMOTE_ADDR="198.51.100.3").status_code == 429


def test_the_address_is_the_one_the_proxy_reports(client):
    """Counted by `get_client_ip` (X-Real-IP first), the address network access
    policies use."""
    for _ in range(60):
        _post(client, open_body(), HTTP_X_REAL_IP="198.51.100.4", REMOTE_ADDR="10.0.0.1")

    refused = _post(
        client, open_body(), HTTP_X_REAL_IP="198.51.100.4", REMOTE_ADDR="10.0.0.2"
    )
    other = _post(
        client, open_body(), HTTP_X_REAL_IP="198.51.100.5", REMOTE_ADDR="10.0.0.1"
    )

    assert refused.status_code == 429
    assert other.status_code == 201


def test_padding_the_forwarded_header_does_not_dodge_the_limit(client):
    """REST framework's default caller identity is the whole X-Forwarded-For
    string, which a caller can vary at will. Only the first address counts
    here."""
    for n in range(60):
        _post(
            client,
            open_body(),
            HTTP_X_FORWARDED_FOR=f"198.51.100.6, 10.0.0.{n}, 172.16.0.{n}",
        )

    refused = _post(
        client, open_body(), HTTP_X_FORWARDED_FOR="198.51.100.6, 10.9.9.9, made-up"
    )

    assert refused.status_code == 429


def test_ipv6_callers_are_counted_by_their_64_network(client):
    for n in range(60):
        response = _post(
            client, open_body(), REMOTE_ADDR=f"2001:db8:aaaa:bbbb::{n + 1:x}"
        )
        assert response.status_code == 201

    same_network = _post(
        client, open_body(), REMOTE_ADDR="2001:db8:aaaa:bbbb:ffff:ffff:ffff:ffff"
    )
    next_network = _post(client, open_body(), REMOTE_ADDR="2001:db8:aaaa:bbbc::1")

    assert same_network.status_code == 429
    assert next_network.status_code == 201
    assert any(
        "webauth:rate:open:2001:db8:aaaa:bbbb::/64:" in key
        for key in _stored("webauth:rate:")
    )


def test_the_full_ipv6_address_is_still_stored_for_display(client):
    opened = _open(client, REMOTE_ADDR="2001:db8:aaaa:bbbb::17")

    assert _session(opened["sessionId"])["ipAddress"] == "2001:db8:aaaa:bbbb::17"


def test_callers_without_a_usable_address_share_one_bucket(client):
    for _ in range(60):
        assert _post(client, open_body(), REMOTE_ADDR="").status_code == 201

    refused = _post(client, open_body(), REMOTE_ADDR="not-an-address")

    assert refused.status_code == 429
    assert any("webauth:rate:open:unknown:" in key for key in _stored("webauth:rate:"))


@pytest.mark.parametrize(
    "address,key",
    [
        ("203.0.113.7", "203.0.113.7"),
        ("2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"),
        ("2001:0DB8:0001:0002::1", "2001:db8:1:2::/64"),
        ("::1", "::/64"),
        ("fe80::1%eth0", "fe80::/64"),
        ("::ffff:203.0.113.7", "203.0.113.7"),
        ("", "unknown"),
        (None, "unknown"),
        ("nonsense", "unknown"),
    ],
)
def test_address_keys(address, key):
    assert webauth.address_key(address) == key


# -- 5. instance-wide ceiling --------------------------------------------------


def test_the_ceiling_defaults_to_1200_a_minute():
    from django.conf import settings

    assert settings.WEBAUTH_MAX_OPENS_PER_MINUTE == 1200


@pytest.mark.parametrize("unset", [None, "", "   "])
def test_the_ceiling_is_1200_when_the_setting_is_not_given(unset):
    from backend.settings import webauth_max_opens_per_minute

    assert webauth_max_opens_per_minute(unset) == 1200


@pytest.mark.parametrize("value,expected", [("1", 1), ("300", 300), (" 5000 ", 5000)])
def test_the_ceiling_is_read_from_the_environment(value, expected):
    from backend.settings import webauth_max_opens_per_minute

    assert webauth_max_opens_per_minute(value) == expected


@pytest.mark.parametrize("value", ["0", "-5", "1.5", "many", "1200 a minute", "1e3"])
def test_a_ceiling_that_is_not_a_whole_number_stops_the_application(value):
    from django.core.exceptions import ImproperlyConfigured

    from backend.settings import webauth_max_opens_per_minute

    with pytest.raises(ImproperlyConfigured, match="WEBAUTH_MAX_OPENS_PER_MINUTE"):
        webauth_max_opens_per_minute(value)


def test_the_setting_comes_from_the_environment_variable_of_the_same_name():
    import backend.settings as project_settings

    with patch.dict("os.environ", {"WEBAUTH_MAX_OPENS_PER_MINUTE": "77"}):
        value = project_settings.webauth_max_opens_per_minute(
            project_settings.os.getenv("WEBAUTH_MAX_OPENS_PER_MINUTE")
        )
    assert value == 77

    import inspect

    assert (
        'webauth_max_opens_per_minute(\n    os.getenv("WEBAUTH_MAX_OPENS_PER_MINUTE")\n)'
        in inspect.getsource(project_settings)
    )


@override_settings(WEBAUTH_MAX_OPENS_PER_MINUTE=3)
def test_the_whole_instance_stores_no_more_than_the_ceiling_a_minute(client, clock):
    for n in range(3):
        assert _post(client, open_body(), REMOTE_ADDR=f"198.51.100.{n}").status_code == 201

    refused = _post(client, open_body(), REMOTE_ADDR="198.51.100.50")

    assert refused.status_code == 429
    assert _retry_after(refused, clock) == 55
    assert len(_stored("webauth:session:")) == 3


@override_settings(WEBAUTH_MAX_OPENS_PER_MINUTE=3)
def test_the_ceiling_resets_with_the_next_minute(client, clock):
    for n in range(4):
        refused = _post(client, open_body(), REMOTE_ADDR=f"198.51.100.{n}")
    assert refused.status_code == 429

    clock.advance(int(refused["Retry-After"]))

    assert _post(client, open_body(), REMOTE_ADDR="198.51.100.60").status_code == 201


@override_settings(WEBAUTH_MAX_OPENS_PER_MINUTE=3)
def test_only_requests_that_are_stored_count_towards_the_ceiling(client, device):
    bad_signature = open_body(device)
    bad_signature["device"]["signature"] = "A" * 86
    for n in range(5):
        _post(client, {"publicKey": "bad"}, REMOTE_ADDR=f"198.51.100.{n}")
        _post(client, bad_signature, REMOTE_ADDR=f"198.51.100.{n}")
        _post(client, _padded(8193), REMOTE_ADDR=f"198.51.100.{n}")
        client.post(OPEN, data="{}", content_type="text/plain")
    assert _stored("webauth:opens:") == []

    for n in range(3):
        assert _post(client, open_body(), REMOTE_ADDR=f"198.51.100.{n}").status_code == 201


@override_settings(WEBAUTH_MAX_OPENS_PER_MINUTE=3)
def test_the_per_address_limit_is_checked_before_the_ceiling(client):
    """A caller over its own limit does not use up the instance's minute."""
    for _ in range(70):
        _post(client, {"publicKey": "bad"}, REMOTE_ADDR="198.51.100.9")

    assert _stored("webauth:opens:") == []
    assert _post(client, open_body(), REMOTE_ADDR="198.51.100.10").status_code == 201


def test_the_instance_counter_lives_two_minutes(client):
    _open(client)

    (key,) = [key for key in cache._cache if "webauth:opens:" in key]
    assert cache._expire_info[key] == pytest.approx(time.time() + 120, abs=5)


# ---------------------------------------------------------------------------
# Polling
# ---------------------------------------------------------------------------


def test_a_new_request_is_pending(client):
    opened = _open(client)

    response = _poll(client, opened["sessionId"], opened["pollSecret"])

    assert response.status_code == 200
    assert response.json() == {"status": "pending", "wrappedPayload": None}


def test_an_approved_request_hands_over_the_sealed_payload(client):
    opened = _open(client)
    webauth.submit_payload(opened["sessionId"], LINK_KEY, wrapped_payload())

    response = _poll(client, opened["sessionId"], opened["pollSecret"])

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "complete"
    assert json.loads(body["wrappedPayload"]) == json.loads(wrapped_payload())


def test_a_denied_request_says_so(client):
    opened = _open(client)
    webauth.deny_session(opened["sessionId"], LINK_KEY)

    response = _poll(client, opened["sessionId"], opened["pollSecret"])

    assert response.status_code == 200
    assert response.json() == {"status": "denied", "wrappedPayload": None}


def _not_found_cases(opened):
    """Every way a poll can miss: (session id, secret)."""
    session_id, secret = opened["sessionId"], opened["pollSecret"]
    flipped_secret = ("0" if secret[0] != "0" else "1") + secret[1:]
    other_id = ("A" if session_id[0] != "A" else "B") + session_id[1:]
    return {
        "unknown id": (other_id, secret),
        "id too short": (session_id[:-1], secret),
        "id too long": (session_id + "A", secret),
        "id with other characters": (session_id[:-1] + "!", secret),
        "id that is a uuid": ("00000000-0000-0000-0000-000000000000", secret),
        "id in another case": (session_id.swapcase(), secret),
        "no secret": (session_id, None),
        "empty secret": (session_id, ""),
        "wrong secret": (session_id, flipped_secret),
        "secret of another request": (session_id, "ab" * 32),
        "secret in upper case": (session_id, secret.upper()),
        "secret cut short": (session_id, secret[:-1]),
        "secret with more after it": (session_id, secret + "00"),
        "the digest instead of the secret": (
            session_id,
            hashlib.blake2b(secret.encode(), digest_size=32).hexdigest(),
        ),
        "secret that is not hex": (session_id, "z" * 64),
    }


@pytest.mark.parametrize("case", list(_not_found_cases({"sessionId": "A" * 22, "pollSecret": "a" * 64})))
def test_every_miss_is_the_same_404(client, case):
    opened = _open(client)
    session_id, secret = _not_found_cases(opened)[case]
    if case == "id in another case" and session_id == opened["sessionId"]:
        pytest.skip("this id has no letters to change case")

    response = _poll(client, session_id, secret)

    assert response.status_code == 404
    assert response.json() == NOT_FOUND
    assert response["Cache-Control"] == "no-store"
    assert "Retry-After" not in response
    # The request is untouched and still answers its owner.
    assert _poll(client, opened["sessionId"], opened["pollSecret"]).status_code == 200


def test_an_expired_request_is_the_same_404(client, clock):
    opened = _open(client)
    clock.advance(599)
    assert _poll(client, opened["sessionId"], opened["pollSecret"]).status_code == 200

    clock.advance(1)
    response = _poll(client, opened["sessionId"], opened["pollSecret"])

    assert response.status_code == 404
    assert response.json() == NOT_FOUND


def test_misses_are_byte_for_byte_identical(client, clock):
    opened = _open(client)
    expired = _open(client)
    session = _session(expired["sessionId"])
    session["expiresAt"] = clock.now - 1
    cache.set(f"webauth:session:{expired['sessionId']}", session, 600)

    responses = [
        _poll(client, session_id, secret)
        for session_id, secret in _not_found_cases(opened).values()
    ]
    responses.append(_poll(client, expired["sessionId"], expired["pollSecret"]))

    shapes = {
        (r.status_code, r.content, tuple(sorted(r.headers.items()))) for r in responses
    }
    assert len(shapes) == 1


def test_the_secret_is_compared_in_constant_time(client):
    opened = _open(client)

    with patch("api.utils.webauth.hmac.compare_digest", return_value=False) as compare:
        response = _poll(client, opened["sessionId"], opened["pollSecret"])

    assert response.status_code == 404
    compare.assert_called_once()
    presented, stored = compare.call_args.args
    assert stored == _session(opened["sessionId"])["pollSecretDigest"]
    assert presented == stored


def test_a_miss_does_the_same_comparison_as_a_hit(client):
    with patch(
        "api.utils.webauth.hmac.compare_digest", wraps=webauth.hmac.compare_digest
    ) as compare:
        _poll(client, "A" * 22, "a" * 64)
        _poll(client, "short", None)

    assert compare.call_count == 2


def test_the_sealed_payload_is_never_shown_without_the_secret(client):
    opened = _open(client)
    webauth.submit_payload(opened["sessionId"], LINK_KEY, wrapped_payload())

    for secret in (None, "ab" * 32):
        response = _poll(client, opened["sessionId"], secret)
        assert response.status_code == 404
        assert b"ph:xw1" not in response.content


@pytest.mark.parametrize("method", ["post", "put", "delete", "patch"])
def test_other_methods_on_poll_are_refused(client, method):
    opened = _open(client)

    response = getattr(client, method)(
        f"{OPEN}{opened['sessionId']}/", **{POLL_SECRET_HEADER: opened["pollSecret"]}
    )

    assert response.status_code == 405
    assert _session(opened["sessionId"]) is not None


# -- poll limits ---------------------------------------------------------------


def test_a_request_can_be_polled_sixty_times_a_minute(client, clock):
    opened = _open(client)
    for _ in range(60):
        assert _poll(client, opened["sessionId"], opened["pollSecret"]).status_code == 200

    refused = _poll(client, opened["sessionId"], opened["pollSecret"])

    assert refused.status_code == 429
    assert _retry_after(refused, clock) == 55
    clock.advance(55)
    assert _poll(client, opened["sessionId"], opened["pollSecret"]).status_code == 200


def test_valid_polls_are_counted_per_request_not_per_address(client):
    """An office behind one address: every login polls at its own pace."""
    logins = [_open(client, REMOTE_ADDR="198.51.100.20") for _ in range(4)]

    for _ in range(60):
        for login in logins:
            response = _poll(
                client, login["sessionId"], login["pollSecret"], REMOTE_ADDR="198.51.100.20"
            )
            assert response.status_code == 200

    assert not any("webauth:rate:miss:" in key for key in _stored("webauth:rate:"))


def test_misses_are_limited_per_address(client, clock):
    for n in range(60):
        response = _poll(client, f"{n:022d}", "a" * 64, REMOTE_ADDR="198.51.100.21")
        assert response.status_code == 404

    refused = _poll(client, "B" * 22, "a" * 64, REMOTE_ADDR="198.51.100.21")
    elsewhere = _poll(client, "B" * 22, "a" * 64, REMOTE_ADDR="198.51.100.22")

    assert refused.status_code == 429
    assert _retry_after(refused, clock) == 55
    assert elsewhere.status_code == 404


def test_wrong_secrets_for_a_real_request_count_as_misses(client):
    opened = _open(client)
    for _ in range(60):
        assert _poll(client, opened["sessionId"], "ab" * 32).status_code == 404

    assert _poll(client, opened["sessionId"], "ab" * 32).status_code == 429
    # They never count against the request itself.
    assert not any("webauth:rate:poll:" in key for key in _stored("webauth:rate:"))


def test_a_valid_poll_still_works_from_an_address_that_is_over_its_misses(client):
    opened = _open(client, REMOTE_ADDR="198.51.100.23")
    for _ in range(61):
        _poll(client, "C" * 22, "a" * 64, REMOTE_ADDR="198.51.100.23")

    response = _poll(
        client, opened["sessionId"], opened["pollSecret"], REMOTE_ADDR="198.51.100.23"
    )

    assert response.status_code == 200


def test_misses_from_ipv6_are_counted_by_the_64_network(client):
    for n in range(60):
        _poll(client, "D" * 22, "a" * 64, REMOTE_ADDR=f"2001:db8:0:1::{n + 1:x}")

    assert _poll(client, "D" * 22, "a" * 64, REMOTE_ADDR="2001:db8:0:1::ffff").status_code == 429
    assert _poll(client, "D" * 22, "a" * 64, REMOTE_ADDR="2001:db8:0:2::1").status_code == 404


def test_polls_do_not_use_up_the_open_limit(client):
    opened = _open(client)
    for _ in range(60):
        _poll(client, opened["sessionId"], opened["pollSecret"])
        _poll(client, "E" * 22, "a" * 64)

    assert _post(client, open_body()).status_code == 201


# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------


def test_complete_removes_everything_kept_for_the_request(client):
    opened = _open(client)
    webauth.submit_payload(opened["sessionId"], LINK_KEY, wrapped_payload())
    assert _stored("webauth:payload:") != []

    response = _complete(client, opened["sessionId"], opened["pollSecret"])

    assert response.status_code == 200
    assert response.json() == {"ok": True}
    assert _stored("webauth:session:") == []
    assert _stored("webauth:payload:") == []
    assert _stored("webauth:denied:") == []
    assert _poll(client, opened["sessionId"], opened["pollSecret"]).status_code == 404


def test_complete_removes_a_denied_request(client):
    opened = _open(client)
    webauth.deny_session(opened["sessionId"], LINK_KEY)

    _complete(client, opened["sessionId"], opened["pollSecret"])

    assert _stored("webauth:session:") == []
    assert _stored("webauth:denied:") == []


@pytest.mark.parametrize("secret", [None, "", "ab" * 32, "z" * 64])
def test_complete_without_the_secret_says_ok_and_removes_nothing(client, secret):
    opened = _open(client)
    webauth.submit_payload(opened["sessionId"], LINK_KEY, wrapped_payload())

    response = _complete(client, opened["sessionId"], secret)

    assert response.status_code == 200
    assert response.json() == {"ok": True}
    polled = _poll(client, opened["sessionId"], opened["pollSecret"])
    assert polled.json()["status"] == "complete"


@pytest.mark.parametrize("session_id", ["F" * 22, "short", "x" * 200, "has spaces"])
def test_complete_for_an_unknown_request_says_ok(client, session_id):
    response = _complete(client, session_id, "a" * 64)

    assert response.status_code == 200
    assert response.json() == {"ok": True}


def test_complete_twice_says_ok_both_times(client):
    opened = _open(client)

    first = _complete(client, opened["sessionId"], opened["pollSecret"])
    second = _complete(client, opened["sessionId"], opened["pollSecret"])

    assert first.json() == second.json() == {"ok": True}


def test_complete_is_counted_with_the_polls_for_that_request(client, clock):
    opened = _open(client)
    for _ in range(60):
        _poll(client, opened["sessionId"], opened["pollSecret"])

    refused = _complete(client, opened["sessionId"], opened["pollSecret"])

    assert refused.status_code == 429
    assert _retry_after(refused, clock) == 55
    assert _session(opened["sessionId"]) is not None


def test_complete_without_the_secret_is_counted_as_a_miss(client):
    for _ in range(60):
        assert _complete(client, "G" * 22, "a" * 64, REMOTE_ADDR="198.51.100.30").status_code == 200

    assert _complete(client, "G" * 22, "a" * 64, REMOTE_ADDR="198.51.100.30").status_code == 429
    assert _poll(client, "G" * 22, "a" * 64, REMOTE_ADDR="198.51.100.30").status_code == 429


@pytest.mark.parametrize("method", ["get", "put", "delete"])
def test_other_methods_on_complete_are_refused(client, method):
    opened = _open(client)

    response = getattr(client, method)(
        f"{OPEN}{opened['sessionId']}/complete/",
        **{POLL_SECRET_HEADER: opened["pollSecret"]},
    )

    assert response.status_code == 405
    assert _session(opened["sessionId"]) is not None


# ---------------------------------------------------------------------------
# The cache cannot be reached
# ---------------------------------------------------------------------------


class _Unreachable:
    """A cache whose every call fails, as when Redis is down."""

    def __getattr__(self, name):
        def fail(*args, **kwargs):
            raise ConnectionError("Error 111 connecting to redis:6379.")

        return fail


def test_open_fails_with_503_when_the_cache_cannot_be_reached(client, device):
    with patch("api.utils.webauth.cache", _Unreachable()):
        response = _post(client, open_body(device))

    assert response.status_code == 503
    assert response.json() == {
        "error": "Login requests are unavailable right now. Try again shortly."
    }
    assert "redis" not in response.content.decode()
    assert _stored("webauth:") == []


def test_open_fails_with_503_when_the_cache_fails_only_at_the_store(client):
    real = webauth.cache

    class _FailsOnSession(_Unreachable):
        def __getattr__(self, name):
            def call(key, *args, **kwargs):
                if "webauth:session:" in str(key):
                    raise ConnectionError("gone")
                return getattr(real, name)(key, *args, **kwargs)

            return call

    with patch("api.utils.webauth.cache", _FailsOnSession()):
        response = _post(client, open_body())

    assert response.status_code == 503
    assert _stored("webauth:session:") == []


def test_poll_fails_with_503_when_the_cache_cannot_be_reached(client):
    opened = _open(client)

    with patch("api.utils.webauth.cache", _Unreachable()):
        response = _poll(client, opened["sessionId"], opened["pollSecret"])

    assert response.status_code == 503
    assert "redis" not in response.content.decode()


def test_complete_still_says_ok_when_the_cache_cannot_be_reached(client):
    opened = _open(client)

    with patch("api.utils.webauth.cache", _Unreachable()):
        response = _complete(client, opened["sessionId"], opened["pollSecret"])

    assert response.status_code == 200
    assert response.json() == {"ok": True}


# ---------------------------------------------------------------------------
# Nothing from a request is logged
# ---------------------------------------------------------------------------


def test_nothing_from_the_body_is_logged(client, device, caplog):
    marker = "do-not-log-me"
    body = open_body(
        device,
        tokenName=marker,
        client=client_body(hostname=marker),
        device_fields={"name": marker},
    )

    with caplog.at_level(logging.DEBUG):
        assert _post(client, body).status_code == 201
        assert _post(client, {**body, "publicKey": marker}).status_code == 400
        assert _post(client, json.dumps(body) + marker).status_code == 400
        body["device"]["signature"] = "A" * 86
        assert _post(client, body).status_code == 400
        with patch("api.utils.webauth.cache", _Unreachable()):
            assert _post(client, body).status_code == 503

    assert marker not in caplog.text
    assert device.public_hex not in caplog.text
    assert SESSION_KEY not in caplog.text


def test_secrets_are_not_logged_when_polling(client, caplog):
    opened = _open(client)

    with caplog.at_level(logging.DEBUG):
        _poll(client, opened["sessionId"], opened["pollSecret"])
        _poll(client, opened["sessionId"], "ab" * 32)
        with patch("api.utils.webauth.cache", _Unreachable()):
            _poll(client, opened["sessionId"], opened["pollSecret"])
            _complete(client, opened["sessionId"], opened["pollSecret"])

    # The id is part of the address, which the web server logs like any
    # other. The secret travels in a header and must never show up.
    assert opened["pollSecret"] not in caplog.text
    assert "ab" * 32 not in caplog.text
