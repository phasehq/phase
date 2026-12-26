"""The proof a device-pinned token must come with: each of the nine rules,
checked directly against `require_device_proof`. No database is needed for
these; `test_device_pinned_tokens.py` runs the same check through real
endpoints with real tokens."""

import hashlib
import json
import time
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from django.core.cache import cache
from django.test import RequestFactory

from api.utils.device_proof import (
    DeviceProofRejected,
    device_fingerprint,
    load_device_public_key,
    require_device_proof,
    verify_device_signature,
)
from tests.webauth_fixtures import DeviceKey, b64url

TOKEN = "5f1c" * 16
URL = "https://console.example.com/service/secrets/tokens/"
PATH = "/secrets/tokens/"

NO_PROOF = (
    'This token is pinned to the device "Nimish\'s MacBook Pro" and only works '
    'with the Phase CLI on that device. Run "phase auth" on this machine to log '
    "in again."
)
WRONG_DEVICE = (
    'This token is pinned to the device "Nimish\'s MacBook Pro". The request '
    "was signed by a different device."
)
CLOCK = "The device proof is too old or from the future. Check this machine's clock."


def _rejected(reason):
    return f"The device proof was rejected ({reason})."


@pytest.fixture(autouse=True)
def _clean_cache():
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def key():
    return DeviceKey()


@pytest.fixture
def device(key):
    """The stored record of `key`: what the check reads from a Device row."""
    return SimpleNamespace(name="Nimish's MacBook Pro", public_key=key.public_hex)


def _request(proof=None, method="GET", path=PATH, **extra):
    if proof is not None:
        extra["HTTP_DPOP"] = proof
    return RequestFactory().generic(method, path, **extra)


def _check(device, proof, method="GET", path=PATH, token=TOKEN, **extra):
    """None when the proof is accepted, else the 401 message."""
    try:
        require_device_proof(_request(proof, method, path, **extra), device, token)
    except DeviceProofRejected as refused:
        assert refused.status_code == 401
        return str(refused.detail)
    return None


def test_a_good_proof_is_accepted(key, device):
    assert _check(device, key.proof("GET", URL, TOKEN)) is None


def test_the_refusal_is_a_401_that_names_the_dpop_scheme(key, device):
    with pytest.raises(DeviceProofRejected) as refused:
        require_device_proof(_request(), device, TOKEN)

    assert refused.value.status_code == 401
    assert refused.value.proof_challenge == 'DPoP error="invalid_dpop_proof"'


# -- 1. one header, at most 4096 characters, three parts -----------------------


@pytest.mark.parametrize("proof", [None, ""])
def test_no_proof_says_which_device_and_what_to_do(device, proof):
    assert _check(device, proof) == NO_PROOF


def test_the_device_name_in_the_message_is_the_stored_one(key):
    device = SimpleNamespace(name='Build "box" 7', public_key=key.public_hex)

    message = _check(device, None)

    assert message.startswith('This token is pinned to the device "Build "box" 7" and')


def test_two_proof_headers_are_refused(key, device):
    """A server hands repeated headers over joined with a comma."""
    first, second = key.proof("GET", URL, TOKEN), key.proof("GET", URL, TOKEN)

    for joined in (f"{first}, {second}", f"{first},{second}", f"{first},"):
        assert _check(device, joined) == _rejected("more than one DPoP header was sent")


def _proof_of_length(key, length):
    """A valid proof padded with an extra claim to exactly `length`."""
    for pad in range(length):
        proof = key.proof("GET", URL, TOKEN, claims={"pad": "p" * pad})
        if len(proof) >= length:
            break
    assert len(proof) == length, "padding moves in steps; adjust the search"
    return proof


def test_a_proof_of_4096_characters_is_accepted(key, device):
    for length in (4096, 4095, 4094):
        try:
            proof = _proof_of_length(key, length)
            break
        except AssertionError:
            continue
    else:
        pytest.fail("could not build a proof near the limit")

    assert len(proof) <= 4096
    assert _check(device, proof) is None


def test_a_proof_over_4096_characters_is_refused(key, device):
    proof = key.proof("GET", URL, TOKEN, claims={"pad": "p" * 3000})

    assert len(proof) > 4096
    assert _check(device, proof) == _rejected("it is too long")


@pytest.mark.parametrize(
    "change",
    [
        lambda p: p.rsplit(".", 1)[0],
        lambda p: p + ".extra",
        lambda p: p.replace(".", ""),
        lambda p: "." + p.split(".", 1)[1],
        lambda p: p.rsplit(".", 1)[0] + ".",
        lambda p: "..",
        lambda p: "not a proof",
    ],
)
def test_a_proof_must_have_three_parts(key, device, change):
    proof = change(key.proof("GET", URL, TOKEN))

    assert _check(device, proof) == _rejected("it is not a signed proof")


@pytest.mark.parametrize(
    "header",
    [
        "!!!!",
        b64url(b"not json"),
        b64url(b"[1, 2]"),
        b64url(b'"text"'),
        b64url(b"\xff\xfe"),
        # Nested deeper than the JSON parser will follow.
        b64url(b"[" * 2400),
        "abcde",
    ],
    ids=[
        "not base64url",
        "not json",
        "a list",
        "a string",
        "not utf-8",
        "nested too deep",
        "impossible length",
    ],
)
def test_a_proof_whose_header_cannot_be_read_is_refused(key, device, header):
    _, claims, signature = key.proof("GET", URL, TOKEN).split(".")

    assert _check(device, f"{header}.{claims}.{signature}") == _rejected(
        "it cannot be read"
    )


def test_a_signature_part_that_is_not_base64url_is_refused(key, device):
    header, claims, signature = key.proof("GET", URL, TOKEN).split(".")

    for bad in (signature[:-1] + "+", signature + "=", "a b"):
        assert _check(device, f"{header}.{claims}.{bad}") == _rejected(
            "it cannot be read"
        )


# -- 2. alg and typ -----------------------------------------------------------


@pytest.mark.parametrize("alg", ["none", "ES384", "HS256", "RS256", "es256", "", None, 256])
def test_the_algorithm_must_be_es256(key, device, alg):
    proof = key.proof("GET", URL, TOKEN, header={"alg": alg})

    assert _check(device, proof) == _rejected("it must be signed with ES256")


def test_an_unsigned_proof_is_refused(key, device):
    header = b64url(json.dumps({"typ": "dpop+jwt", "alg": "none", "jwk": key.jwk}).encode())
    claims = key.proof("GET", URL, TOKEN).split(".")[1]

    assert _check(device, f"{header}.{claims}.AAAA") == _rejected(
        "it must be signed with ES256"
    )


@pytest.mark.parametrize("typ", ["jwt", "JWT", "DPoP+JWT", "at+jwt", "", None])
def test_the_type_must_be_dpop_jwt(key, device, typ):
    proof = key.proof("GET", URL, TOKEN, header={"typ": typ})

    assert _check(device, proof) == _rejected('its type must be "dpop+jwt"')


# -- 3. the signature verifies against the stored key ---------------------------


def test_a_proof_signed_by_another_key_under_the_right_header_is_refused(key, device):
    """The header names the pinned device, but the pinned device did not sign."""
    proof = key.proof("GET", URL, TOKEN, signer=DeviceKey())

    assert _check(device, proof) == _rejected("the signature does not match")


def test_the_key_in_the_header_is_never_used_to_verify(key, device):
    """A proof that is fully consistent with its own header key, made by
    someone who does not hold the pinned device's key."""
    thief = DeviceKey()
    proof = thief.proof("GET", URL, TOKEN)

    assert _check(device, proof) == WRONG_DEVICE
    # And the same proof is fine for a token pinned to the thief's own device.
    own = SimpleNamespace(name="other", public_key=thief.public_hex)
    assert _check(own, proof) is None


def test_changed_claims_break_the_signature(key, device):
    header, _, signature = key.proof("GET", URL, TOKEN).split(".")
    _, other_claims, _ = key.proof("DELETE", URL, TOKEN).split(".")

    assert _check(device, f"{header}.{other_claims}.{signature}", method="DELETE") == (
        _rejected("the signature does not match")
    )


def test_a_changed_header_breaks_the_signature(key, device):
    _, claims, signature = key.proof("GET", URL, TOKEN).split(".")
    header = b64url(
        json.dumps({"typ": "dpop+jwt", "alg": "ES256", "jwk": key.jwk, "x": 1}).encode()
    )

    assert _check(device, f"{header}.{claims}.{signature}") == _rejected(
        "the signature does not match"
    )


@pytest.mark.parametrize(
    "signature",
    [b"\x00" * 64, b"\xff" * 64, b"\x01" * 63, b"\x01" * 65, b"\x01" * 32, b"\x01"],
)
def test_a_signature_that_is_not_a_valid_raw_pair_is_refused(key, device, signature):
    proof = key.proof("GET", URL, TOKEN, signature=signature)

    assert _check(device, proof) == _rejected("the signature does not match")


def test_an_asn1_signature_is_refused(key, device):
    """The signature is raw r || s, as in JWS, not the ASN.1 form."""
    header, claims, _ = key.proof("GET", URL, TOKEN).split(".")
    der = key.sign_der(f"{header}.{claims}".encode())

    assert _check(device, f"{header}.{claims}.{b64url(der)}") == _rejected(
        "the signature does not match"
    )


def test_a_stored_key_that_is_not_a_point_refuses_everything(key):
    broken = SimpleNamespace(name="Nimish's MacBook Pro", public_key="04" + "00" * 64)
    proof = key.proof("GET", URL, TOKEN)

    assert _check(broken, proof) == WRONG_DEVICE
    assert _check(SimpleNamespace(name="x", public_key="zz"), proof) == _rejected(
        "it cannot be read"
    )


# -- 4. the header names the stored key -----------------------------------------


def _jwk_cases(key):
    other = DeviceKey().jwk
    good = key.jwk
    return {
        "another device": other,
        "x of another device": {**good, "x": other["x"]},
        "y of another device": {**good, "y": other["y"]},
        "missing": None,
        "not an object": "jwk",
        "a list": [good],
        "an RSA key": {**good, "kty": "RSA"},
        "another curve": {**good, "crv": "P-384"},
        "no x": {k: v for k, v in good.items() if k != "x"},
        "no y": {k: v for k, v in good.items() if k != "y"},
        "x too short": {**good, "x": good["x"][:-2]},
        "x not base64url": {**good, "x": good["x"][:-1] + "+"},
        "x a number": {**good, "x": 1},
        "x with padding": {**good, "x": good["x"] + "="},
    }


@pytest.mark.parametrize("case", list(_jwk_cases(DeviceKey())))
def test_a_header_that_does_not_name_the_pinned_device_is_refused(key, device, case):
    jwk = _jwk_cases(key)[case]
    proof = key.proof("GET", URL, TOKEN, header={"jwk": jwk})

    assert _check(device, proof) == WRONG_DEVICE


def test_extra_jwk_members_do_not_matter(key, device):
    proof = key.proof("GET", URL, TOKEN, header={"jwk": {**key.jwk, "kid": "1", "use": "sig"}})

    assert _check(device, proof) is None


# -- 5. htm is the request method -----------------------------------------------


@pytest.mark.parametrize("method", ["GET", "POST", "PUT", "DELETE", "PATCH"])
def test_the_proof_is_for_one_method(key, device, method):
    assert _check(device, key.proof(method, URL, TOKEN), method=method) is None

    for other in {"GET", "POST", "PUT", "DELETE"} - {method}:
        assert _check(device, key.proof(other, URL, TOKEN), method=method) == _rejected(
            "it was signed for another request method"
        )


@pytest.mark.parametrize("htm", ["get", "Get", "", None, 1, ["GET"]])
def test_the_method_must_match_exactly(key, device, htm):
    proof = key.proof("GET", URL, TOKEN, claims={"htm": htm})

    assert _check(device, proof) == _rejected("it was signed for another request method")


def test_a_missing_method_is_refused(key, device):
    proof = key.proof("GET", URL, TOKEN, drop=["htm"])

    assert _check(device, proof) == _rejected("it was signed for another request method")


# -- 6. htu is this path, with or without /service --------------------------------


@pytest.mark.parametrize(
    "htu",
    [
        "https://console.example.com/service/secrets/tokens/",
        "https://console.example.com/secrets/tokens/",
        "http://localhost/service/secrets/tokens/",
        "https://console.example.com:8443/service/secrets/tokens/",
        "https://console.example.com/service/secrets/tokens/?app_id=1&env=dev",
        "https://console.example.com/service/secrets/tokens/#fragment",
        "/service/secrets/tokens/",
        "/secrets/tokens/",
        "https://console.example.com/service/secrets%2Ftokens/",
    ],
)
def test_the_proof_address_may_carry_the_service_prefix_or_not(key, device, htu):
    assert _check(device, key.proof("GET", htu, TOKEN)) is None


@pytest.mark.parametrize(
    "htu",
    [
        "https://console.example.com/service/secrets/",
        "https://console.example.com/service/secrets/tokens",
        "https://console.example.com/service/secrets/tokens//",
        "https://console.example.com/service/service/secrets/tokens/",
        "https://console.example.com/servicex/secrets/tokens/",
        "https://console.example.com/public/secrets/tokens/",
        "https://console.example.com/service/v1/apps/",
        "https://console.example.com/",
        "https://console.example.com",
        "https://console.example.com/SERVICE/secrets/tokens/",
        "https://console.example.com/service/Secrets/Tokens/",
        "https://console.example.com/other?x=/service/secrets/tokens/",
        "https://console.example.com/other#/secrets/tokens/",
        "secrets/tokens/",
        "",
        "https://[not-an-address/secrets/tokens/",
    ],
)
def test_a_proof_for_another_address_is_refused(key, device, htu):
    assert _check(device, key.proof("GET", htu, TOKEN)) == _rejected(
        "it was signed for another address"
    )


@pytest.mark.parametrize("htu", [None, 7, ["/secrets/tokens/"], {"path": "/secrets/tokens/"}])
def test_an_address_that_is_not_text_is_refused(key, device, htu):
    proof = key.proof("GET", URL, TOKEN, claims={"htu": htu})

    assert _check(device, proof) == _rejected("it was signed for another address")


def test_a_missing_address_is_refused(key, device):
    proof = key.proof("GET", URL, TOKEN, drop=["htu"])

    assert _check(device, proof) == _rejected("it was signed for another address")


def test_the_path_is_the_one_the_backend_routed(key, device):
    """With the prefix already removed by a proxy or the backend's middleware,
    a proof for either form of the address is accepted, for that path only."""
    apps = "https://console.example.com/service/v1/apps/"

    assert _check(device, key.proof("GET", apps, TOKEN), path="/v1/apps/") is None
    assert _check(device, key.proof("GET", apps, TOKEN), path="/v1/apps/abc/") == (
        _rejected("it was signed for another address")
    )
    public = "https://console.example.com/service/public/v1/secrets/"
    assert _check(device, key.proof("GET", public, TOKEN), path="/public/v1/secrets/") is None


def test_the_query_string_of_the_request_does_not_matter(key, device):
    proof = key.proof("GET", URL, TOKEN)

    assert _check(device, proof, path=PATH + "?app_id=1&env=dev") is None


# -- 7. iat within 120 seconds, either side ---------------------------------------


@pytest.fixture
def frozen():
    """The clock the proof check reads, stopped."""
    now = float(int(time.time()))
    with patch("api.utils.device_proof.time") as module:
        module.time.return_value = now
        yield now


@pytest.mark.parametrize("offset", [0, 1, -1, 60, -60, 119, -119, 120, -120])
def test_a_proof_within_two_minutes_of_the_server_clock_is_accepted(
    key, device, frozen, offset
):
    proof = key.proof("GET", URL, TOKEN, claims={"iat": int(frozen) + offset})

    assert _check(device, proof) is None


@pytest.mark.parametrize("offset", [121, -121, 300, -300, 86400, -86400, 10**12])
def test_a_proof_further_from_the_server_clock_is_refused(key, device, frozen, offset):
    proof = key.proof("GET", URL, TOKEN, claims={"iat": int(frozen) + offset})

    assert _check(device, proof) == CLOCK


def test_the_allowance_is_exact_on_both_sides(key, device, frozen):
    for iat, accepted in (
        (frozen - 120.0, True),
        (frozen - 120.5, False),
        (frozen + 120.0, True),
        (frozen + 120.5, False),
    ):
        proof = key.proof("GET", URL, TOKEN, claims={"iat": iat})
        assert (_check(device, proof) is None) is accepted, iat


@pytest.mark.parametrize(
    "iat", ["now", "1796723041", None, True, False, [1796723041], {}, 0, -1, 10**400]
)
def test_an_issue_time_that_is_not_a_usable_number_is_refused(key, device, iat):
    proof = key.proof("GET", URL, TOKEN, claims={"iat": iat})

    assert _check(device, proof) == CLOCK


@pytest.mark.parametrize("literal", ["NaN", "Infinity", "-Infinity"])
def test_not_a_number_is_never_fresh(key, device, literal):
    """JSON parsers here accept these words; none of them may pass."""
    claims = (
        '{"jti":"%s","htm":"GET","htu":"%s","iat":%s,"ath":"%s"}'
        % (
            "j" * 22,
            URL,
            literal,
            b64url(hashlib.sha256(TOKEN.encode()).digest()),
        )
    )
    header = key.proof("GET", URL, TOKEN).split(".")[0]
    signing_input = f"{header}.{b64url(claims.encode())}"
    proof = f"{signing_input}.{b64url(key.sign_raw(signing_input.encode()))}"

    assert _check(device, proof) == CLOCK


def test_a_missing_issue_time_is_refused(key, device):
    proof = key.proof("GET", URL, TOKEN, drop=["iat"])

    assert _check(device, proof) == CLOCK


# -- 8. ath is the hash of the presented token ------------------------------------


def test_a_proof_for_another_token_is_refused(key, device):
    proof = key.proof("GET", URL, "ab" * 32)

    assert _check(device, proof) == _rejected("it was signed for another token")


@pytest.mark.parametrize(
    "ath",
    [
        "",
        None,
        7,
        ["x"],
        hashlib.sha256(TOKEN.encode()).hexdigest(),
        b64url(hashlib.sha256(TOKEN.encode()).digest()) + "=",
        b64url(hashlib.sha256(TOKEN.encode()).digest())[:-1],
        b64url(hashlib.sha256(TOKEN.upper().encode()).digest()),
        b64url(hashlib.sha256(f"User {TOKEN}".encode()).digest()),
        "é" * 43,
    ],
)
def test_the_token_hash_must_match_exactly(key, device, ath):
    proof = key.proof("GET", URL, TOKEN, claims={"ath": ath})

    assert _check(device, proof) == _rejected("it was signed for another token")


def test_a_missing_token_hash_is_refused(key, device):
    proof = key.proof("GET", URL, TOKEN, drop=["ath"])

    assert _check(device, proof) == _rejected("it was signed for another token")


def test_the_token_hash_is_compared_in_constant_time(key, device):
    proof = key.proof("GET", URL, TOKEN)
    expected = b64url(hashlib.sha256(TOKEN.encode()).digest()).encode()

    with patch(
        "api.utils.device_proof.hmac.compare_digest", return_value=False
    ) as compare:
        message = _check(device, proof)

    # The header key comparison comes first and refuses when patched this way.
    assert message == WRONG_DEVICE
    with patch("api.utils.device_proof._header_names_stored_key", return_value=True):
        with patch(
            "api.utils.device_proof.hmac.compare_digest", return_value=False
        ) as compare:
            message = _check(device, key.proof("GET", URL, TOKEN))
    assert message == _rejected("it was signed for another token")
    compare.assert_called_once_with(expected, expected)


# -- 9. jti: 16 to 128 characters, used once ---------------------------------------


@pytest.mark.parametrize("length", [16, 22, 64, 128])
def test_a_proof_id_of_16_to_128_characters_is_accepted(key, device, length):
    proof = key.proof("GET", URL, TOKEN, claims={"jti": "j" * length})

    assert _check(device, proof) is None


@pytest.mark.parametrize("jti", ["", "j" * 15, "j" * 129, "j" * 1000, None, 1234567890123456, ["j" * 16]])
def test_a_proof_id_of_another_length_or_type_is_refused(key, device, jti):
    proof = key.proof("GET", URL, TOKEN, claims={"jti": jti})

    assert _check(device, proof) == _rejected("its id must be 16 to 128 characters")


def test_a_missing_proof_id_is_refused(key, device):
    proof = key.proof("GET", URL, TOKEN, drop=["jti"])

    assert _check(device, proof) == _rejected("its id must be 16 to 128 characters")


def test_a_proof_works_once(key, device):
    proof = key.proof("GET", URL, TOKEN)

    assert _check(device, proof) is None
    assert _check(device, proof) == _rejected("it was already used")
    assert _check(device, proof) == _rejected("it was already used")


def test_a_new_proof_with_a_used_id_is_refused(key, device):
    jti = "k" * 22

    assert _check(device, key.proof("GET", URL, TOKEN, claims={"jti": jti})) is None
    again = key.proof("POST", URL, TOKEN, claims={"jti": jti})
    assert _check(device, again, method="POST") == _rejected("it was already used")


def test_proof_ids_are_remembered_per_device_key(key, device):
    other_key = DeviceKey()
    other = SimpleNamespace(name="other", public_key=other_key.public_hex)
    jti = "m" * 22

    assert _check(device, key.proof("GET", URL, TOKEN, claims={"jti": jti})) is None
    assert _check(other, other_key.proof("GET", URL, TOKEN, claims={"jti": jti})) is None


def test_the_same_device_key_shares_its_ids_across_records(key, device):
    """One machine pinned in two organisations is two records with one key."""
    twin = SimpleNamespace(name="the same Mac, another organisation", public_key=key.public_hex)
    proof = key.proof("GET", URL, TOKEN)

    assert _check(device, proof) is None
    assert _check(twin, proof) == _rejected("it was already used")


def test_proof_ids_are_remembered_for_five_minutes(key, device):
    assert _check(device, key.proof("GET", URL, TOKEN)) is None

    (entry,) = [k for k in cache._cache if "webauth:jti:" in k]
    assert cache._expire_info[entry] == pytest.approx(time.time() + 300, abs=5)
    # Neither the key nor the id is stored as it was sent.
    assert key.public_hex not in entry
    assert hashlib.sha256(key.point).hexdigest() in entry


def test_a_refused_proof_does_not_use_up_its_id(key, device):
    """Only a proof that passes everything else is remembered."""
    jti = "n" * 22
    wrong_method = key.proof("POST", URL, TOKEN, claims={"jti": jti})
    assert _check(device, wrong_method) is not None
    stale = key.proof("GET", URL, TOKEN, claims={"jti": jti, "iat": int(time.time()) - 600})
    assert _check(device, stale) == CLOCK
    assert not [k for k in cache._cache if "webauth:jti:" in k]

    assert _check(device, key.proof("GET", URL, TOKEN, claims={"jti": jti})) is None


def test_the_proof_is_refused_when_the_cache_cannot_be_reached(key, device):
    class _Unreachable:
        def add(self, *args, **kwargs):
            raise ConnectionError("Error 111 connecting to redis:6379.")

    with patch("api.utils.device_proof.cache", _Unreachable()):
        message = _check(device, key.proof("GET", URL, TOKEN))

    assert message == _rejected("it could not be checked for reuse, try again shortly")
    assert "redis" not in message


def test_odd_characters_in_a_proof_id_are_handled(key, device):
    for jti in ("é" * 16, "🙂" * 16, "a b\tc\n" * 4):
        assert _check(device, key.proof("GET", URL, TOKEN, claims={"jti": jti})) is None


def test_claims_that_are_not_an_object_are_refused(key, device):
    header = key.proof("GET", URL, TOKEN).split(".")[0]
    for claims in (b"[1]", b'"text"', b"12", b"not json", b"\xff"):
        signing_input = f"{header}.{b64url(claims)}"
        proof = f"{signing_input}.{b64url(key.sign_raw(signing_input.encode()))}"
        assert _check(device, proof) == _rejected("it cannot be read")


# -- the key helpers ---------------------------------------------------------------


def test_fingerprint_is_the_first_16_hex_of_the_sha256_of_the_raw_key(key):
    assert device_fingerprint(key.public_hex) == hashlib.sha256(key.point).hexdigest()[:16]
    assert len(device_fingerprint(key.public_hex)) == 16


def test_raw_signatures_verify_and_anything_else_does_not(key):
    message = b"phase"
    signature = key.sign_raw(message)

    assert verify_device_signature(key.public_hex, signature, message) is True
    assert verify_device_signature(key.public_hex, signature, b"other") is False
    assert verify_device_signature(DeviceKey().public_hex, signature, message) is False
    assert verify_device_signature(key.public_hex, signature[:-1], message) is False
    assert verify_device_signature(key.public_hex, key.sign_der(message), message) is False
    assert verify_device_signature(key.public_hex, "text", message) is False
    assert verify_device_signature("04" + "00" * 64, signature, message) is False


@pytest.mark.parametrize(
    "bad",
    [None, 4, "", "04", "04" + "00" * 64, "04" + "ff" * 64, "02" + "11" * 32, "zz" * 65],
)
def test_only_an_uncompressed_p256_point_loads(key, bad):
    assert load_device_public_key(key.public_hex) is not None
    with pytest.raises(ValueError):
        load_device_public_key(bad)
    with pytest.raises(ValueError):
        load_device_public_key(key.public_hex.upper())
