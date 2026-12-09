"""Shared helpers for the relayed CLI login and device proof tests: a software
device key that signs the way the Phase CLI does, and the bodies it sends."""

import base64
import hashlib
import json
import secrets
import time

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

# The vector the backend, the Console and the CLI all test against.
VECTOR_SESSION_KEY = "9b2e4c61f0a87d35e2c94b1076af3d58c41e7b920d6fa3158e04c7b2916d5fa0"
VECTOR_VERIFICATION_CODE = "BFF9-BFFF"
VECTOR_BINDING_MESSAGE_SHA256 = (
    "ff1f4869c2e7c5e0fe2f10db121a05f48c3669a3de3d72ed4fc64e78aeda6cc0"
)

SESSION_KEY = "ab" * 32
POLL_SECRET_HEADER = "HTTP_X_PHASE_WEBAUTH_SECRET"


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sealed(marker="a", body=b"sealed value for the cli, forty bytes long!!"):
    """A well-formed `ph:v1:` sealed value. Not decryptable, like any value the
    backend relays."""
    return f"ph:v1:{marker * 64}:{base64.b64encode(body).decode('ascii')}"


def wrapped_payload(**overrides):
    payload = {
        "pss": sealed("c"),
        "email": sealed("d"),
        "pinned": True,
        "lifetime": 2592000,
    }
    payload.update(overrides)
    return json.dumps({k: v for k, v in payload.items() if v is not None})


class DeviceKey:
    """A software P-256 device key."""

    def __init__(self):
        self._key = ec.generate_private_key(ec.SECP256R1())
        self.point = self._key.public_key().public_bytes(
            serialization.Encoding.X962,
            serialization.PublicFormat.UncompressedPoint,
        )
        self.public_hex = self.point.hex()
        self.fingerprint = hashlib.sha256(self.point).hexdigest()[:16]

    @property
    def jwk(self):
        return {
            "kty": "EC",
            "crv": "P-256",
            "x": b64url(self.point[1:33]),
            "y": b64url(self.point[33:65]),
        }

    def sign_raw(self, message):
        """ECDSA P-256 with SHA-256, as raw r || s (64 bytes)."""
        r, s = decode_dss_signature(self._key.sign(message, ec.ECDSA(hashes.SHA256())))
        return r.to_bytes(32, "big") + s.to_bytes(32, "big")

    def sign_der(self, message):
        return self._key.sign(message, ec.ECDSA(hashes.SHA256()))

    def binding_signature(self, session_key=SESSION_KEY):
        """What the CLI sends as `device.signature` when it opens a request."""
        message = ("phase-webauth-device-v1\n" + session_key).encode("utf-8")
        return b64url(self.sign_raw(message))

    def device_body(self, session_key=SESSION_KEY, **overrides):
        body = {
            "name": "Nimish's MacBook Pro",
            "keyKind": "secure_enclave",
            "publicKey": self.public_hex,
            "signature": self.binding_signature(session_key),
        }
        body.update(overrides)
        return body

    def proof(
        self,
        method,
        url,
        token,
        *,
        header=None,
        claims=None,
        drop=(),
        signer=None,
        signature=None,
    ):
        """The `DPoP` header value for one request. `header` and `claims`
        override fields, `drop` removes claims, `signer` signs with another
        key, `signature` replaces the signature bytes."""
        protected = {"typ": "dpop+jwt", "alg": "ES256", "jwk": self.jwk}
        protected.update(header or {})
        body = {
            "jti": b64url(secrets.token_bytes(16)),
            "htm": method,
            "htu": url,
            "iat": int(time.time()),
            "ath": b64url(hashlib.sha256(token.encode("ascii")).digest()),
        }
        body.update(claims or {})
        for name in drop:
            body.pop(name, None)
        signing_input = "{}.{}".format(
            b64url(json.dumps(protected, separators=(",", ":")).encode()),
            b64url(json.dumps(body, separators=(",", ":")).encode()),
        )
        if signature is None:
            signature = (signer or self).sign_raw(signing_input.encode("ascii"))
        return f"{signing_input}.{b64url(signature)}"


def client_body(**overrides):
    body = {
        "cliVersion": "2.5.0",
        "os": "macOS",
        "osVersion": "27.2.1",
        "arch": "arm64",
        "kind": "laptop",
        "model": "MacBook Pro",
        "chip": "Apple M3 Max",
        "modelId": "Mac15,9",
        "hostname": "Nimishs-MacBook-Pro.local",
        "user": "nimish",
        "terminal": "iTerm",
        "aiTool": "",
        "ssh": False,
        "container": False,
        "ci": False,
    }
    body.update(overrides)
    return body


def open_body(device_key=None, session_key=SESSION_KEY, **overrides):
    """The body of `POST webauth/v2/`, as the CLI sends it."""
    body = {
        "publicKey": session_key,
        "requestedType": "personal",
        "tokenName": "nimish@Nimishs-MacBook-Pro",
        "requestedLifetime": 2592000,
        "client": client_body(),
    }
    if device_key is not None:
        body["device"] = device_key.device_body(session_key)
    body.update(overrides)
    return body


# ---------------------------------------------------------------------------
# Rows, for the tests that use the database
# ---------------------------------------------------------------------------


def make_member(suffix):
    """An organisation with one Owner. Returns the rows as attributes."""
    from types import SimpleNamespace

    from api.models import CustomUser, Organisation, OrganisationMember, Role

    organisation = Organisation.objects.create(
        name=f"Device pin org {suffix}", identity_key="00" * 32
    )
    role = Role.objects.create(
        organisation=organisation, name="Owner", is_default=True, managed_key="owner"
    )
    user = CustomUser.objects.create_user(
        username=f"device-pin-{suffix}", email=f"device-pin-{suffix}@example.com"
    )
    member = OrganisationMember.objects.create(
        user=user, organisation=organisation, role=role
    )
    return SimpleNamespace(
        organisation=organisation, role=role, user=user, member=member
    )


def make_device(organisation, device_key, member=None, name="Nimish's MacBook Pro"):
    from api.models import Device

    return Device.objects.create(
        organisation=organisation,
        name=name,
        kind="laptop",
        model="MacBook Pro",
        chip="Apple M3 Max",
        os="macOS",
        os_version="27.2.1",
        key_kind="secure_enclave",
        public_key=device_key.public_hex,
        created_by=member,
    )
