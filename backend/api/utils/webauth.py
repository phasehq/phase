"""Relayed CLI login: short-lived login requests kept in the cache.

The Phase CLI opens a request without credentials, shows a link and a code,
and polls. A signed-in Console user approves the request in a browser, which
makes a token and seals it to the CLI's one-time key. The backend only relays
the sealed value; it can never read it.

The one-time key is an X-Wing public key (ML-KEM-768 with X25519): 1216 bytes,
too long for a link. The link carries the key's BLAKE2b-256 hash, the "link
key". The backend keeps the key and hands it to the approval page, which
seals to it only after checking it against the hash in its link. The link key
is also what the page sends to read a request or to act on one, so the
request id alone is never enough: the key is handed only to someone who
already holds its hash.

Everything a caller without credentials can do stays in the cache. The
database is written only at approval, by a signed-in user.

Cache keys. All of them expire on their own, so there is nothing to clean up:

    webauth:session:<id>                 the open request            600 s
    webauth:payload:<id>                 the sealed token, set once  120 s at most
    webauth:denied:<id>                  the request was denied      until the request expires
    webauth:opens:<minute>               requests stored that minute, whole instance
    webauth:rate:<kind>:<key>:<minute>   per-address and per-request counters
"""

import hashlib
import hmac
import ipaddress
import json
import math
import re
import secrets
import time
import unicodedata
from base64 import b64decode
from datetime import datetime, timezone as dt_timezone

from django.conf import settings
from django.core.cache import cache

from api.models import Device
from api.utils.device_proof import (
    base64url_decode,
    device_fingerprint,
    load_device_public_key,
    verify_device_signature,
)

SESSION_TTL_SECONDS = 600
# How long the sealed token waits for the CLI after approval.
PAYLOAD_TTL_SECONDS = 120
# What the CLI is told to wait between polls.
POLL_INTERVAL_SECONDS = 2

MAX_OPEN_BODY_BYTES = 8192
MAX_WRAPPED_PAYLOAD_BYTES = 8192

# Rate limits, a minute. Constants, so every install gets the same ones; only
# the instance-wide ceiling is a setting (WEBAUTH_MAX_OPENS_PER_MINUTE).
RATE_WINDOW_SECONDS = 60
OPENS_PER_ADDRESS = 60
POLLS_PER_REQUEST = 60
MISSES_PER_ADDRESS = 60
INSTANCE_COUNTER_TTL_SECONDS = 120

POLL_SECRET_HEADER = "X-Phase-Webauth-Secret"

MIN_LIFETIME_SECONDS = 60
MAX_LIFETIME_SECONDS = 315360000

REQUESTED_TYPES = ("personal", "service_account", "agent")
DEVICE_KINDS = ("laptop", "desktop", "server", "vm", "container", "unknown")
DEVICE_KEY_KINDS = ("secure_enclave", "software")

TOKEN_NAME_MAX_LENGTH = 64
DEVICE_NAME_MAX_LENGTH = 64
CLIENT_TEXT_LIMITS = {
    "cliVersion": 32,
    "os": 32,
    "osVersion": 64,
    "arch": 16,
    "kind": 16,
    "model": 64,
    "chip": 64,
    "modelId": 32,
    "hostname": 128,
    "user": 64,
    "terminal": 32,
    "aiTool": 32,
}
CLIENT_FLAGS = ("ssh", "container", "ci")

STATUS_PENDING = "pending"
STATUS_COMPLETE = "complete"
STATUS_DENIED = "denied"

SESSION_ID_RE = re.compile(r"[A-Za-z0-9_-]{22}")
# An X-Wing public key: an ML-KEM-768 key (1184 bytes) then an X25519 key (32).
SESSION_KEY_BYTES = 1216
SESSION_KEY_RE = re.compile(r"[0-9a-f]{%d}" % (2 * SESSION_KEY_BYTES))
# The BLAKE2b-256 hash of a session key, as the link carries it.
LINK_KEY_RE = re.compile(r"[0-9a-f]{64}")
POLL_SECRET_RE = re.compile(r"[0-9a-f]{64}")
DEVICE_SIGNATURE_RE = re.compile(r"[A-Za-z0-9_-]{86}")
SEALED_VALUE_RE = re.compile(r"ph:xw1:([A-Za-z0-9+/]+={0,2})")
# The least a sealed value can hold: an X-Wing ciphertext (1120 bytes), a
# nonce (24) and the tag of an empty box (16).
SEALED_VALUE_MIN_BYTES = 1120 + 24 + 16

# The first line of what a device key signs; see `device_binding_message`.
DEVICE_BINDING_PREFIX = "phase-webauth-device-v2"
DEVICE_BINDING_CLIENT_FIELDS = ("kind", "os", "osVersion", "model", "chip")
# How far the CLI's clock may be from this server's when its device key signs.
DEVICE_BINDING_MAX_SKEW_SECONDS = 300

# Removed from every text value before it is stored, because the approval page
# shows these values: control characters, format characters (text-direction
# marks and overrides, zero-width characters), lone surrogates, and line and
# paragraph separators.
_REMOVED_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Zl", "Zp"})


class InvalidRequest(Exception):
    """An open request breaks a rule. The message says which one."""


class RateLimited(Exception):
    """A limit was reached. `retry_after` is the wait in whole seconds."""

    def __init__(self, retry_after):
        super().__init__("rate limited")
        self.retry_after = retry_after


class WebAuthError(Exception):
    """A login request cannot be acted on. The message is for the person at
    the approval page; `code` lets the page tell the cases apart."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _expired():
    return WebAuthError(
        "WEBAUTH_EXPIRED", "This login request has expired. Run `phase auth` again."
    )


def _link_not_valid():
    return WebAuthError("WEBAUTH_LINK_INVALID", "This link is not valid.")


def _already_approved():
    return WebAuthError(
        "WEBAUTH_ALREADY_APPROVED", "This login request has already been approved."
    )


def _denied():
    return WebAuthError("WEBAUTH_DENIED", "This login request was denied.")


def _payload_not_valid():
    return WebAuthError(
        "WEBAUTH_PAYLOAD_INVALID", "The sealed token is not in the expected form."
    )


# ---------------------------------------------------------------------------
# The body of an open request
# ---------------------------------------------------------------------------


def clean_text(value):
    """`value` without characters that could hide or reorder what the approval
    page shows, trimmed."""
    return "".join(
        ch for ch in value if unicodedata.category(ch) not in _REMOVED_CATEGORIES
    ).strip()


def device_binding_message(session_public_key, issued_at, key_kind, client, name):
    """The bytes a device key signs to tie itself, at one time and with what the
    CLI says about its machine, to one login request. The values are the text
    as sent, before cleaning; an absent client field is empty text."""
    client = client or {}
    lines = [
        DEVICE_BINDING_PREFIX,
        session_public_key,
        str(issued_at),
        key_kind,
        *(client.get(field) or "" for field in DEVICE_BINDING_CLIENT_FIELDS),
        name,
    ]
    return "\n".join(lines).encode("utf-8")


def _has_control_characters(value):
    # A line break could blur where a signed value ends; a lone surrogate is not UTF-8.
    return any(unicodedata.category(ch) in ("Cc", "Cs") for ch in value)


def link_key_for(session_public_key):
    """What a login request's link carries for its key: the BLAKE2b-256 hash
    of the key's bytes, in lowercase hex. libsodium's `crypto_generichash`
    with 32 bytes of output and no key gives the same value in the browser."""
    return hashlib.blake2b(
        bytes.fromhex(session_public_key), digest_size=32
    ).hexdigest()


def _text(source, field, label, limit):
    """The cleaned text of an optional field, or None when it is absent."""
    value = source.get(field)
    if value is None:
        return None
    if not isinstance(value, str):
        raise InvalidRequest(f"{label} must be text.")
    cleaned = clean_text(value)
    if len(cleaned) > limit:
        raise InvalidRequest(f"{label} can be at most {limit} characters.")
    return cleaned


def _validated_client(client):
    if client is None:
        client = {}
    if not isinstance(client, dict):
        raise InvalidRequest("client must be an object.")

    fields = {
        field: _text(client, field, f"client.{field}", limit)
        for field, limit in CLIENT_TEXT_LIMITS.items()
    }
    if fields["kind"] is not None and fields["kind"] not in DEVICE_KINDS:
        raise InvalidRequest(
            "client.kind must be one of: " + ", ".join(DEVICE_KINDS) + "."
        )
    for flag in CLIENT_FLAGS:
        value = client.get(flag)
        if value is not None and not isinstance(value, bool):
            raise InvalidRequest(f"client.{flag} must be true or false.")
        fields[flag] = value
    return fields


def _validated_device(device, session_public_key, client):
    """The device fields to keep, after checking that the device key signed
    this request's one-time key, the time and the machine's description.
    `client` is the request's client object as sent."""
    if not isinstance(device, dict):
        raise InvalidRequest("device must be an object.")

    name = _text(device, "name", "device.name", DEVICE_NAME_MAX_LENGTH)
    if not name:
        raise InvalidRequest("device.name is required.")

    key_kind = device.get("keyKind")
    if key_kind not in DEVICE_KEY_KINDS:
        raise InvalidRequest(
            "device.keyKind must be one of: " + ", ".join(DEVICE_KEY_KINDS) + "."
        )

    public_key = device.get("publicKey")
    try:
        load_device_public_key(public_key)
    except ValueError:
        raise InvalidRequest(
            "device.publicKey must be a P-256 public key: 130 lowercase hex "
            "characters, uncompressed."
        )

    signature = device.get("signature")
    if not isinstance(signature, str) or not DEVICE_SIGNATURE_RE.fullmatch(signature):
        raise InvalidRequest(
            "device.signature must be 86 base64url characters without padding."
        )

    issued_at = device.get("issuedAt")
    if isinstance(issued_at, bool) or not isinstance(issued_at, int):
        raise InvalidRequest(
            "device.issuedAt must be a whole number of seconds since 1970 "
            "(Unix time)."
        )
    if abs(int(time.time()) - issued_at) > DEVICE_BINDING_MAX_SKEW_SECONDS:
        raise InvalidRequest(
            "device.issuedAt is more than 5 minutes from the Console's clock. "
            "Check this machine's clock, then run `phase auth` again."
        )

    client = client or {}
    signed = {"device.name": device["name"]}
    for field in DEVICE_BINDING_CLIENT_FIELDS:
        signed[f"client.{field}"] = client.get(field)
    for label, value in signed.items():
        if isinstance(value, str) and _has_control_characters(value):
            raise InvalidRequest(f"{label} cannot contain control characters.")

    if not verify_device_signature(
        public_key,
        base64url_decode(signature),
        device_binding_message(
            session_public_key, issued_at, key_kind, client, device["name"]
        ),
    ):
        raise InvalidRequest("device.signature does not match this login request.")

    return {"name": name, "keyKind": key_kind, "publicKey": public_key}


def validate_open_request(body):
    """The fields of an open request that are kept, cleaned and checked.

    Only the listed fields are read; anything else in `body` is dropped.
    Raises InvalidRequest for a wrong type, a value over its cap, or a device
    signature that does not verify.
    """
    if not isinstance(body, dict):
        raise InvalidRequest("The request body must be a JSON object.")

    public_key = body.get("publicKey")
    if not isinstance(public_key, str) or not SESSION_KEY_RE.fullmatch(public_key):
        raise InvalidRequest(
            "publicKey must be an X-Wing public key: "
            f"{2 * SESSION_KEY_BYTES} lowercase hex characters."
        )

    requested_type = body.get("requestedType")
    if requested_type is not None and requested_type not in REQUESTED_TYPES:
        raise InvalidRequest(
            "requestedType must be one of: " + ", ".join(REQUESTED_TYPES) + "."
        )

    token_name = _text(body, "tokenName", "tokenName", TOKEN_NAME_MAX_LENGTH)

    lifetime = body.get("requestedLifetime")
    if lifetime is not None and (
        isinstance(lifetime, bool)
        or not isinstance(lifetime, int)
        or not MIN_LIFETIME_SECONDS <= lifetime <= MAX_LIFETIME_SECONDS
    ):
        raise InvalidRequest(
            "requestedLifetime must be a whole number of seconds from "
            f"{MIN_LIFETIME_SECONDS} to {MAX_LIFETIME_SECONDS}."
        )

    client = _validated_client(body.get("client"))

    device = body.get("device")
    if device is not None:
        device = _validated_device(device, public_key, body.get("client"))

    return {
        "publicKey": public_key,
        "linkKey": link_key_for(public_key),
        "requestedType": requested_type,
        "tokenName": token_name or None,
        "requestedLifetime": lifetime,
        "client": client,
        "device": device,
    }


# ---------------------------------------------------------------------------
# Caller addresses and rate limits
# ---------------------------------------------------------------------------


def address_key(address):
    """The form of a caller's address used to count and compare callers.

    One IPv6 line gets a whole /64, so an IPv6 address is reduced to its /64
    network. `unknown` when there is no usable address.
    """
    if not address:
        return "unknown"
    try:
        parsed = ipaddress.ip_address(address)
    except ValueError:
        return "unknown"
    if parsed.version == 6:
        if parsed.ipv4_mapped is not None:
            return str(parsed.ipv4_mapped)
        network = ipaddress.IPv6Address((int(parsed) >> 64) << 64)
        return f"{network}/64"
    return str(parsed)


def same_address(first, second):
    """True when both addresses are known and count as the same caller."""
    if not first or not second:
        return False
    first_key, second_key = address_key(first), address_key(second)
    return first_key != "unknown" and first_key == second_key


def _increment(key, ttl):
    """Count one under `key`, keeping the window's life. Returns the count."""
    if cache.add(key, 1, timeout=ttl):
        return 1
    try:
        count = cache.incr(key)
    except ValueError:
        # Expired between add() and incr(): start again.
        cache.add(key, 1, timeout=ttl)
        return 1
    if count == 1:
        # incr() recreated an expired key without a life of its own.
        cache.touch(key, ttl)
    return count


def _window(now):
    """(number of the current window, whole seconds until the next one)."""
    remaining = RATE_WINDOW_SECONDS - now % RATE_WINDOW_SECONDS
    return int(now // RATE_WINDOW_SECONDS), max(1, math.ceil(remaining))


def limit(kind, key, allowed):
    """Count one call of `kind` for `key` in the current minute. Raises
    RateLimited once the count passes `allowed`."""
    window, retry_after = _window(time.time())
    count = _increment(f"webauth:rate:{kind}:{key}:{window}", RATE_WINDOW_SECONDS)
    if count > allowed:
        raise RateLimited(retry_after)


def limit_instance_opens():
    """Count one request about to be stored against the instance-wide ceiling.
    Raises RateLimited when this minute is full."""
    window, retry_after = _window(time.time())
    count = _increment(f"webauth:opens:{window}", INSTANCE_COUNTER_TTL_SECONDS)
    if count > settings.WEBAUTH_MAX_OPENS_PER_MINUTE:
        raise RateLimited(retry_after)


# ---------------------------------------------------------------------------
# The stored request
# ---------------------------------------------------------------------------


def _session_key(session_id):
    return f"webauth:session:{session_id}"


def _payload_key(session_id):
    return f"webauth:payload:{session_id}"


def _denied_key(session_id):
    return f"webauth:denied:{session_id}"


def as_datetime(epoch_seconds):
    """The stored form of a time (seconds since the epoch) as a UTC datetime."""
    return datetime.fromtimestamp(epoch_seconds, tz=dt_timezone.utc)


def _poll_secret_digest(poll_secret):
    return hashlib.blake2b(poll_secret.encode("utf-8"), digest_size=32).hexdigest()


# Compared against when there is no request, so both cases do the same work.
_NO_DIGEST = "0" * 64


def open_session(fields, ip_address):
    """Store a validated open request. Returns (stored request, poll secret).

    The poll secret is handed to the CLI once; only its digest is kept.
    """
    poll_secret = secrets.token_hex(32)
    now = time.time()
    session = {
        **fields,
        "ipAddress": ip_address,
        "pollSecretDigest": _poll_secret_digest(poll_secret),
        "createdAt": now,
        "expiresAt": now + SESSION_TTL_SECONDS,
    }
    for _ in range(3):
        # 16 random bytes: 22 base64url characters.
        session["id"] = secrets.token_urlsafe(16)
        if cache.add(
            _session_key(session["id"]), session, timeout=SESSION_TTL_SECONDS
        ):
            return session, poll_secret
    # add() only fails for an id that is taken, which random ids never are.
    raise RuntimeError("The login request could not be stored.")


def get_session(session_id):
    """The live request with this id, or None when it is unknown, expired or
    the id is malformed."""
    if not isinstance(session_id, str) or not SESSION_ID_RE.fullmatch(session_id):
        return None
    session = cache.get(_session_key(session_id))
    if not isinstance(session, dict) or session["expiresAt"] <= time.time():
        return None
    return session


def session_for_poll(session_id, poll_secret):
    """The live request when `poll_secret` is its secret, else None. Unknown,
    expired, malformed and wrong secret are not told apart."""
    session = get_session(session_id)
    well_formed = isinstance(poll_secret, str) and bool(
        POLL_SECRET_RE.fullmatch(poll_secret)
    )
    presented = _poll_secret_digest(poll_secret if well_formed else "")
    stored = session["pollSecretDigest"] if session is not None else _NO_DIGEST
    matches = hmac.compare_digest(presented, stored)
    if session is None or not well_formed or not matches:
        return None
    return session


def session_state(session_id):
    """(status, sealed payload). The payload is None unless the status is
    complete."""
    payload_key, denied_key = _payload_key(session_id), _denied_key(session_id)
    found = cache.get_many([payload_key, denied_key])
    payload = found.get(payload_key)
    denied = denied_key in found
    if payload is not None and not denied:
        return STATUS_COMPLETE, payload
    if denied and payload is None:
        return STATUS_DENIED, None
    # Neither, or an approval and a denial that are racing each other: one of
    # them is about to withdraw.
    return STATUS_PENDING, None


def _require_link_key(session, link_key):
    """Refuse anyone who does not hold this request's link. The link key is
    the hash of the request's key, so the id alone is not enough to read the
    request or to act on it."""
    if not isinstance(link_key, str) or not LINK_KEY_RE.fullmatch(link_key):
        raise _link_not_valid()
    if not hmac.compare_digest(link_key, session["linkKey"]):
        raise _link_not_valid()


def session_for_holder(session_id, link_key):
    """The live request, for someone who holds its link to read: None when it
    is unknown or has expired. This is the only way the request's key leaves
    the backend, and it goes only to someone who already holds its hash."""
    session = get_session(str(session_id))
    if session is None:
        return None
    _require_link_key(session, link_key)
    return session


def _session_for_link(session_id, link_key):
    """The live request, for someone who holds its link to act on."""
    session = session_for_holder(session_id, link_key)
    if session is None:
        raise _expired()
    return session


def _require_pending(session_id):
    status, _ = session_state(session_id)
    if status == STATUS_COMPLETE:
        raise _already_approved()
    if status == STATUS_DENIED:
        raise _denied()


def _remaining_seconds(session):
    return int(session["expiresAt"] - time.time())


def _sealed(value):
    """True for a `ph:xw1:<base64>` sealed value that is long enough to be
    one. Only its shape is checked: the backend cannot open it."""
    if not isinstance(value, str):
        return False
    match = SEALED_VALUE_RE.fullmatch(value)
    if not match:
        return False
    try:
        raw = b64decode(match.group(1), validate=True)
    except ValueError:
        return False
    return len(raw) >= SEALED_VALUE_MIN_BYTES


def clean_wrapped_payload(wrapped_payload):
    """The sealed payload as it is kept for the CLI: a JSON object with a
    sealed `pss`, and optionally a sealed `email`, a boolean `pinned` and a
    whole-number `lifetime` (0 for never, or 60 to 315360000 seconds).
    Anything else is refused."""
    if (
        not isinstance(wrapped_payload, str)
        or len(wrapped_payload.encode("utf-8", "surrogatepass"))
        > MAX_WRAPPED_PAYLOAD_BYTES
    ):
        raise _payload_not_valid()
    try:
        payload = json.loads(wrapped_payload)
    except (ValueError, RecursionError):
        raise _payload_not_valid()
    if not isinstance(payload, dict) or set(payload) - {
        "pss",
        "email",
        "pinned",
        "lifetime",
    }:
        raise _payload_not_valid()
    # An optional field given as null is the same as leaving it out.
    payload = {
        name: value
        for name, value in payload.items()
        if value is not None or name == "pss"
    }

    if not _sealed(payload.get("pss")):
        raise _payload_not_valid()
    if "email" in payload and not _sealed(payload["email"]):
        raise _payload_not_valid()
    if "pinned" in payload and not isinstance(payload["pinned"], bool):
        raise _payload_not_valid()
    if "lifetime" in payload:
        lifetime = payload["lifetime"]
        if (
            isinstance(lifetime, bool)
            or not isinstance(lifetime, int)
            or not (
                lifetime == 0
                or MIN_LIFETIME_SECONDS <= lifetime <= MAX_LIFETIME_SECONDS
            )
        ):
            raise _payload_not_valid()

    # Written out again, so exactly the checked fields reach the CLI.
    return json.dumps(payload, separators=(",", ":"))


def submit_payload(session_id, link_key, wrapped_payload):
    """Hand in the sealed token for a pending request. Works once."""
    session = _session_for_link(session_id, link_key)
    _require_pending(session["id"])
    payload = clean_wrapped_payload(wrapped_payload)

    ttl = min(PAYLOAD_TTL_SECONDS, _remaining_seconds(session))
    if ttl < 2:
        raise _expired()

    # add() is the gate: of two approvals only the first is kept.
    if not cache.add(_payload_key(session["id"]), payload, timeout=ttl):
        raise _already_approved()
    # A denial that arrived at the same moment wins.
    if cache.get(_denied_key(session["id"])) is not None:
        cache.delete(_payload_key(session["id"]))
        raise _denied()
    # The request now ends just before the sealed token does, so it can never
    # look pending again. touch() cannot bring back a request the CLI has
    # already confirmed and removed.
    cache.touch(_session_key(session["id"]), ttl - 1)


def deny_session(session_id, link_key):
    """Deny a pending request. Works once."""
    session = _session_for_link(session_id, link_key)
    _require_pending(session["id"])

    ttl = _remaining_seconds(session)
    if ttl < 1:
        raise _expired()

    if not cache.add(_denied_key(session["id"]), 1, timeout=ttl):
        raise _denied()
    # An approval that arrived at the same moment wins.
    if cache.get(_payload_key(session["id"])) is not None:
        cache.delete(_denied_key(session["id"]))
        raise _already_approved()


def complete_session(session_id):
    """Remove a request and everything kept for it."""
    cache.delete_many(
        [_session_key(session_id), _payload_key(session_id), _denied_key(session_id)]
    )


# ---------------------------------------------------------------------------
# Pinning a new token to the device behind a request
# ---------------------------------------------------------------------------


def session_for_pin(pin_session_id, pin_session_key):
    """The pending request a new token is to be pinned to, or None when no
    pin was asked for. Both arguments must be given, or neither."""
    if pin_session_id is None and pin_session_key is None:
        return None
    if not pin_session_id or not pin_session_key:
        raise WebAuthError(
            "WEBAUTH_PIN_ARGUMENTS",
            "To pin a token, give both pinSessionId and pinSessionKey.",
        )
    session = _session_for_link(pin_session_id, pin_session_key)
    _require_pending(session["id"])
    if not session.get("device"):
        raise WebAuthError(
            "WEBAUTH_NO_DEVICE",
            "This login request has no device key, so the token cannot be pinned.",
        )
    return session


def device_for_session(session, organisation, member):
    """The organisation's record of the device behind `session`, made on first
    use. What the CLI said about the machine is refreshed every time.

    Call it in the transaction that creates the token.
    """
    client = session["client"]
    described = {
        "name": session["device"]["name"],
        "key_kind": session["device"]["keyKind"],
        "kind": client.get("kind") or "",
        "model": client.get("model") or "",
        "chip": client.get("chip") or "",
        "os": client.get("os") or "",
        "os_version": client.get("osVersion") or "",
    }
    device, _ = Device.objects.update_or_create(
        organisation=organisation,
        public_key=session["device"]["publicKey"],
        defaults=described,
        create_defaults={**described, "created_by": member},
    )
    return device


def session_device_fingerprint(session):
    return device_fingerprint(session["device"]["publicKey"])
