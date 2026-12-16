"""Device keys, and the proof a pinned token must come with.

A device key is a P-256 key the Phase CLI keeps on one machine (in the Secure
Enclave on a Mac, a software key elsewhere). The CLI signs every request with
it. A token that was pinned to a device at login is accepted only when the
request carries a fresh proof signed by that device's key, so a copied token
is useless on its own.

The proof is a compact JWS in the `DPoP` header, shaped after RFC 9449:

    header  {"typ": "dpop+jwt", "alg": "ES256", "jwk": {P-256 public key}}
    claims  jti, htm (method), htu (URL), iat (seconds), ath (hash of the token)

It is parsed by hand: the signature is always checked against the key stored
with the device, never against the key the header carries.
"""

import base64
import hashlib
import hmac
import json
import re
import time
from urllib.parse import unquote, urlsplit

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from django.core.cache import cache
from rest_framework import exceptions

# Lowercase hex of an uncompressed P-256 point: 04 || X || Y.
DEVICE_PUBLIC_KEY_RE = re.compile(r"04[0-9a-f]{128}")
_BASE64URL_RE = re.compile(r"[A-Za-z0-9_-]+")

PROOF_HEADER = "DPoP"
PROOF_MAX_LENGTH = 4096
# How far the proof's clock may be from ours, either side.
PROOF_MAX_CLOCK_SKEW_SECONDS = 120
# How long a proof's id is remembered. Longer than the time a proof can stay
# fresh (twice the clock allowance), so a proof can never be used twice.
PROOF_REPLAY_TTL_SECONDS = 300
PROOF_ID_MIN_LENGTH = 16
PROOF_ID_MAX_LENGTH = 128

# Clients reach the backend under this prefix; a proxy or the backend's own
# middleware removes it before routing.
SERVICE_PREFIX = "/service"


def base64url_decode(value):
    """Bytes for unpadded base64url text. ValueError for anything else."""
    if not isinstance(value, str) or not _BASE64URL_RE.fullmatch(value):
        raise ValueError("not base64url")
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def base64url_encode(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def load_device_public_key(public_key_hex):
    """The key for its stored form. ValueError when the text is not the
    lowercase hex of an uncompressed point on the P-256 curve."""
    if not isinstance(public_key_hex, str) or not DEVICE_PUBLIC_KEY_RE.fullmatch(
        public_key_hex
    ):
        raise ValueError("not an uncompressed P-256 public key")
    return ec.EllipticCurvePublicKey.from_encoded_point(
        ec.SECP256R1(), bytes.fromhex(public_key_hex)
    )


def verify_device_signature(public_key_hex, signature, message):
    """True when `signature` (raw r || s, 64 bytes) over `message` was made by
    the device key. ECDSA P-256 with SHA-256."""
    if not isinstance(signature, bytes) or len(signature) != 64:
        return False
    r = int.from_bytes(signature[:32], "big")
    s = int.from_bytes(signature[32:], "big")
    try:
        load_device_public_key(public_key_hex).verify(
            encode_dss_signature(r, s), message, ec.ECDSA(hashes.SHA256())
        )
    except (InvalidSignature, ValueError):
        return False
    return True


def device_fingerprint(public_key_hex):
    """Short form of a device key for people to compare. Display only."""
    return hashlib.sha256(bytes.fromhex(public_key_hex)).hexdigest()[:16]


class DeviceProofRejected(exceptions.AuthenticationFailed):
    """A pinned token was used without a valid proof from its device (401).

    The response carries the message under `detail` as well as under `error`,
    the key the rest of the API uses, because the CLI reads `detail` here.

    It also names the DPoP scheme in `WWW-Authenticate` (RFC 9449, section
    7.1). A client can then tell "this request's proof was refused", which a
    retry or a fixed clock may cure, from "this token is gone", which nothing
    cures. Every other 401 keeps the `Bearer` challenge.
    """

    keep_detail = True
    proof_challenge = 'DPoP error="invalid_dpop_proof"'


def _rejected(reason):
    return DeviceProofRejected(f"The device proof was rejected ({reason}).")


def _header_names_stored_key(jwk, stored_point):
    """True when the header's `jwk` is the point stored with the device."""
    if not isinstance(jwk, dict):
        return False
    if jwk.get("kty") != "EC" or jwk.get("crv") != "P-256":
        return False
    try:
        x = base64url_decode(jwk.get("x"))
        y = base64url_decode(jwk.get("y"))
    except ValueError:
        return False
    if len(x) != 32 or len(y) != 32:
        return False
    return hmac.compare_digest(b"\x04" + x + y, stored_point)


def _proof_names_this_path(htu, request):
    """True when the path of `htu` is the path this request was routed on, or
    that path with the `/service` prefix clients put in front."""
    if not isinstance(htu, str):
        return False
    try:
        signed_path = urlsplit(htu).path
    except ValueError:
        return False
    path = request.path_info
    accepted = (path, SERVICE_PREFIX + path)
    return signed_path in accepted or unquote(signed_path) in accepted


def _claim_proof_id(stored_point, proof_id):
    """Remember a proof's id for this device key. False when it was seen
    already. Raises when the cache cannot be reached."""
    key = "webauth:jti:{}:{}".format(
        hashlib.sha256(stored_point).hexdigest(),
        hashlib.sha256(proof_id.encode("utf-8", "surrogatepass")).hexdigest(),
    )
    return bool(cache.add(key, 1, timeout=PROOF_REPLAY_TTL_SECONDS))


def require_device_proof(request, device, token_value):
    """Refuse the request unless it carries a fresh proof, signed by the key
    of `device`, for this method, this path and this token.

    Called only for a token that is pinned to `device`, after the token is
    known to exist and be live. Raises DeviceProofRejected (401) with a
    message that says what to do; returns nothing when the proof holds.
    """
    name = device.name

    proof = request.headers.get(PROOF_HEADER)
    if not proof:
        raise DeviceProofRejected(
            f'This token is pinned to the device "{name}" and only works with '
            'the Phase CLI on that device. Run "phase auth" on this machine to '
            "log in again."
        )
    # A server joins repeated headers with commas; a proof never has one.
    if "," in proof:
        raise _rejected("more than one DPoP header was sent")
    if len(proof) > PROOF_MAX_LENGTH:
        raise _rejected("it is too long")
    parts = proof.strip().split(".")
    if len(parts) != 3 or not all(parts):
        raise _rejected("it is not a signed proof")

    try:
        header = json.loads(base64url_decode(parts[0]))
        signature = base64url_decode(parts[2])
        stored_point = bytes.fromhex(device.public_key)
    except (ValueError, RecursionError):
        raise _rejected("it cannot be read")
    if not isinstance(header, dict):
        raise _rejected("it cannot be read")

    if header.get("alg") != "ES256":
        raise _rejected("it must be signed with ES256")
    if header.get("typ") != "dpop+jwt":
        raise _rejected('its type must be "dpop+jwt"')

    if not _header_names_stored_key(header.get("jwk"), stored_point):
        raise DeviceProofRejected(
            f'This token is pinned to the device "{name}". The request was '
            "signed by a different device."
        )
    # Always the stored key: the header's key only says which device signed.
    signed = f"{parts[0]}.{parts[1]}".encode("ascii")
    if not verify_device_signature(device.public_key, signature, signed):
        raise _rejected("the signature does not match")

    try:
        claims = json.loads(base64url_decode(parts[1]))
    except (ValueError, RecursionError):
        raise _rejected("it cannot be read")
    if not isinstance(claims, dict):
        raise _rejected("it cannot be read")

    if claims.get("htm") != request.method:
        raise _rejected("it was signed for another request method")
    if not _proof_names_this_path(claims.get("htu"), request):
        raise _rejected("it was signed for another address")

    issued_at = claims.get("iat")
    fresh = False
    if isinstance(issued_at, (int, float)) and not isinstance(issued_at, bool):
        try:
            # NaN compares false, so it is never fresh.
            fresh = abs(time.time() - issued_at) <= PROOF_MAX_CLOCK_SKEW_SECONDS
        except OverflowError:
            fresh = False
    if not fresh:
        raise DeviceProofRejected(
            "The device proof is too old or from the future. Check this "
            "machine's clock."
        )

    token_hash = claims.get("ath")
    expected_hash = base64url_encode(
        hashlib.sha256(token_value.encode("utf-8")).digest()
    )
    if not isinstance(token_hash, str) or not hmac.compare_digest(
        token_hash.encode("utf-8", "surrogatepass"), expected_hash.encode("ascii")
    ):
        raise _rejected("it was signed for another token")

    proof_id = claims.get("jti")
    if (
        not isinstance(proof_id, str)
        or not PROOF_ID_MIN_LENGTH <= len(proof_id) <= PROOF_ID_MAX_LENGTH
    ):
        raise _rejected("its id must be 16 to 128 characters")
    # Last, so only a proof that is otherwise good is remembered.
    try:
        first_use = _claim_proof_id(stored_point, proof_id)
    except Exception:
        raise _rejected("it could not be checked for reuse, try again shortly")
    if not first_use:
        raise _rejected("it was already used")
