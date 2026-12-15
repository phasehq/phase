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

# The vector the backend, the Console and the CLI all test against: the public
# key of the key pair in libsodium's own X-Wing test (seed 00 01 02 ... 1f),
# with the link key, the code in request VECTOR_SESSION_ID and the binding
# message's hash for it. The binding is for the VECTOR_BINDING_* values below.
VECTOR_SESSION_KEY = (
    "6f54098a0a0e641146614b6960ba60d8603d62f447f9ab499b47bd6906cc40b0"
    "61d8634a3e88906f284958e7441ca6c725cbb97095b7671a462b6681c9e6580b"
    "bc8d60b149fa60261043afbba52f205a6028384851596adf371abea98d334738"
    "3d2bb673438f6783612bf87014f7b91a89740265345df679340473d1c4c17688"
    "6e5e29b8f058bb7c735316686cff5c3beb8c261cb00970a69c1afcc54b94cb86"
    "e1ce63ba636e395ca45101e21c7bd04c313ea19af24141efd2ad44416a25ba4f"
    "65910ef7d8809c3093f04aaf00e3cd96e35c4aa3c802c18ad6f39da4b4b8d98c"
    "8bd7902d83a07ba45396674a60243cab93e80fd9b1c8777376a9cc0d6fa115e2"
    "639380b9c6be7848bd13588c64703a0535d19a0f81633a976a0a105b66ee285d"
    "0fd255e82c0331925f4383b6efc761ef6099235a0b98726358aa9d01b8b89651"
    "9f921474bb7c14bb22252b5c2f10d41246c9b23e7644849367f541a15f63bc92"
    "8a39bb7bc73f07b665c496bb6558c8f45489a72ec4bacd34e9c594c33871b723"
    "f03495e88b4391ab26e43043deb6117b3919e45c4c1b16ab28e47ddd72366385"
    "4766192fc1806ca70abb786cbdb30932e68c8a370bcfb07983a012c3266b93ef"
    "a62657f4b838374cb0bb95e0ec06541b0765d99cf153bc6b96135ca780a55b36"
    "47789e31915e46283cf9c7bb6e8453fb6682105141f1dc0d00d85eed703b6c6c"
    "961f79c845276b4248949c06782e513eb2991b95d96042e38cbeda352449b2b5"
    "084ebda5226a6206400789130a3096449848b629feea4a2c2a743c4a0ddc9cb3"
    "f3d676fc563731b26c4a1a66dc8459170056d57697f1443b81a9a34412bb7bf0"
    "5f3327575a5911dd301d6053867f3c3080711f1bf11587b0bb2984276b2685e7"
    "756210e4b3f8955384231e558c6f510c91e0fc56b5d1885ff2949e95a46bc1be"
    "e1fa71f5027e10c443b0e91d0fd7440f467a27221212e88f5c6ba64296cae0d2"
    "07bfc60f88c7cfb5c45aa1839d18cb37c45843e5426a4a90c802b6428f953c35"
    "9c4ac0603452fac0b7361e2fd35dcc885a92145d4fca0158f1b7d70b4bcd118e"
    "4a2a4154438df310c44a9a1b99ea415907267a88b0624241579c1722f46ed61c"
    "2e3eca545c9970517175399b800db25da39593d06490d7142c00e88d2db047e9"
    "898bdb7acb7ed907f6e30416cc0de54a242c0a2126302f5d54c85bc66ac2f83c"
    "797945b5067caa42bd2e0c19ca97506e507ab0a5c9f5633708499c19f24aec51"
    "3bd3903a5d73b6ec4991f7c72eb991c1c37889805cb1ea38a0cc02176b27c58d"
    "638ce5a32668457cf9b9be027ca0214057971725d54102e8996716eb2ad82345"
    "3b605b855370b1b21b3932cded4160aa9973c7ebae5ac4764d94cf7cc9506f07"
    "7bad73012dbb4ac8140a38746412eb33c9514596205f707635862217d9b60918"
    "c6268d9344915b847a2476c1a270f154a5c84234165acfc869398702cea9e9a0"
    "7e7b0e99ea9bdcb7841fe9c0fa25c8338092561a3edddc7001f478ad65781a60"
    "24aad165d9b6979adac448a4462f564685527f762434fe9a425a84437b457392"
    "eca80c913506151e3a13239f342fca7655b6eaae845a221ceb3e67f5639c6193"
    "f6fdeef57e399b808b7f3aa2b5740aaded90163dc5d775c9faf7f1fbd075dab3"
    "44e9d7d146647281fbba7b3c56cafd5833b7a930ec4206e7c3a6d7764fe81d7a"
)
VECTOR_LINK_KEY = "3153bedde9d5e8406a7874c46d5f58f1706fcf133b8975b20c35319dfd540157"
VECTOR_SESSION_ID = "Zk3vN0qXh2s8Jc4LwP1tQg"
VECTOR_VERIFICATION_CODE = "CC9E-259D"
VECTOR_BINDING_ISSUED_AT = 1765800000
VECTOR_BINDING_DEVICE_NAME = "Nimish\u2019s MacBook Pro"
VECTOR_BINDING_MESSAGE_SHA256 = (
    "22f9d620eaa7bfa57c1a8630d59bf79303f3fece86b732f3871e0ebd177d921b"
)
BINDING_CLIENT_FIELDS = ("kind", "os", "osVersion", "model", "chip")

# A login request's one-time key has the shape of an X-Wing public key, and
# its link carries the key's BLAKE2b-256 hash.
def link_key_of(session_key):
    return hashlib.blake2b(bytes.fromhex(session_key), digest_size=32).hexdigest()


SESSION_KEY = "ab" * 1216
LINK_KEY = link_key_of(SESSION_KEY)
# A second login request's key and link key.
OTHER_SESSION_KEY = "cd" * 1216
OTHER_LINK_KEY = link_key_of(OTHER_SESSION_KEY)
POLL_SECRET_HEADER = "HTTP_X_PHASE_WEBAUTH_SECRET"


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sealed(marker="a", body=b"sealed value for the cli, forty bytes long!!"):
    """A well-formed `ph:xw1:` sealed value: an X-Wing ciphertext's 1120 bytes,
    a 24-byte nonce and a box. Not decryptable, like any value the backend
    relays."""
    raw = marker.encode("ascii") * 1120 + b"n" * 24 + body
    return "ph:xw1:" + base64.b64encode(raw).decode("ascii")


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

    def sign_binding(self, session_key, device, client):
        """The `device.signature` for a device object and the client object
        sent with it."""
        message = binding_message(
            session_key,
            device.get("issuedAt"),
            device.get("keyKind"),
            client,
            device.get("name"),
        )
        return b64url(self.sign_raw(message))

    def binding_signature(self, session_key=SESSION_KEY):
        """What the CLI sends as `device.signature` with the default body."""
        return self.device_body(session_key)["signature"]

    def device_body(self, session_key=SESSION_KEY, client=None, **overrides):
        """What the CLI sends as `device`, signed after the overrides, with
        `client` (the default client when None) as the client it is sent with."""
        body = {
            "name": "Nimish's MacBook Pro",
            "keyKind": "secure_enclave",
            "publicKey": self.public_hex,
            "issuedAt": int(time.time()),
        }
        body.update(overrides)
        if "signature" not in overrides:
            body["signature"] = self.sign_binding(
                session_key, body, client_body() if client is None else client
            )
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


def binding_message(session_key, issued_at, key_kind, client, name):
    """What a device key signs when the CLI opens a request, built the way the
    CLI builds it: these lines joined with "\n". An absent client field is
    empty text."""

    def text(value):
        return value if isinstance(value, str) else "" if value is None else str(value)

    client = client if isinstance(client, dict) else {}
    lines = [
        "phase-webauth-device-v2",
        session_key,
        text(issued_at),
        text(key_kind),
        *(text(client.get(field)) for field in BINDING_CLIENT_FIELDS),
        text(name),
    ]
    return "\n".join(lines).encode("utf-8", "surrogatepass")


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


def open_body(
    device_key=None, session_key=SESSION_KEY, device_fields=None, **overrides
):
    """The body of `POST webauth/v2/`, as the CLI sends it. The device, with
    `device_fields` over its defaults, is signed for the body's own client."""
    body = {
        "publicKey": session_key,
        "requestedType": "personal",
        "tokenName": "nimish@Nimishs-MacBook-Pro",
        "requestedLifetime": 2592000,
        "client": client_body(),
    }
    body.update(overrides)
    if device_key is not None and "device" not in overrides:
        body["device"] = device_key.device_body(
            session_key, client=body.get("client") or {}, **(device_fields or {})
        )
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
