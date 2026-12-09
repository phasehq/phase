"""Device-pinned tokens through real endpoints, with real rows.

A token that points to a device is refused unless the request carries a proof
signed by that device; a token without one behaves exactly as before."""

import json
from datetime import timedelta

import pytest
from django.core.cache import cache
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from api.models import AgentToken, ServiceAccount, ServiceAccountToken, UserToken
from tests.webauth_fixtures import DeviceKey, make_device, make_member

BOOTSTRAP = "/secrets/tokens/"
HOST_URL = "https://console.example.com"
EXPIRED = "Token expired or deleted"


@pytest.fixture(autouse=True)
def _clean_cache():
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def key():
    return DeviceKey()


@pytest.fixture
def account(db):
    return make_member("rest")


def _user_token(account, device=None, value="aa" * 32, **fields):
    return UserToken.objects.create(
        user=account.member,
        name="cli login",
        identity_key="bb" * 32,
        token=value,
        wrapped_key_share="cc" * 32,
        device=device,
        **fields,
    )


def _service_account_token(account, device=None, value="dd" * 32, **fields):
    service_account = ServiceAccount.objects.create(
        organisation=account.organisation, name="deploy bot", role=account.role
    )
    return ServiceAccountToken.objects.create(
        service_account=service_account,
        name="cli login",
        identity_key="bb" * 32,
        token=value,
        wrapped_key_share="cc" * 32,
        created_by=account.member,
        device=device,
        **fields,
    )


def _get(path, kind, value, proof=None, client=None, **extra):
    extra["HTTP_AUTHORIZATION"] = f"Bearer {kind} {value}"
    if proof is not None:
        extra["HTTP_DPOP"] = proof
    return (client or Client()).get(path, **extra)


def _refused(response, message=None):
    assert response.status_code == 401, response.content
    body = response.json()
    # DRF's own key, which the CLI reads, and the key the rest of the API uses.
    assert body["detail"] == body["error"]
    assert set(body) == {"detail", "error"}
    # Names the DPoP scheme, so a client can tell a refused proof from a
    # token that is gone (which keeps the Bearer challenge).
    assert response["WWW-Authenticate"] == 'DPoP error="invalid_dpop_proof"'
    if message is not None:
        assert body["detail"] == message
    return body["detail"]


# ---------------------------------------------------------------------------
# Personal access tokens
# ---------------------------------------------------------------------------


def test_a_pinned_personal_token_works_with_a_proof_from_its_device(account, key):
    token = _user_token(account, make_device(account.organisation, key, account.member))

    response = _get(
        BOOTSTRAP, "User", token.token, key.proof("GET", HOST_URL + BOOTSTRAP, token.token)
    )

    assert response.status_code == 200, response.content
    assert response.json()["wrapped_key_share"] == token.wrapped_key_share
    assert response.json()["user_id"] == str(account.member.id)


def test_a_pinned_personal_token_without_a_proof_is_refused(account, key):
    token = _user_token(account, make_device(account.organisation, key, account.member))

    response = _get(BOOTSTRAP, "User", token.token)

    _refused(
        response,
        'This token is pinned to the device "Nimish\'s MacBook Pro" and only works '
        'with the Phase CLI on that device. Run "phase auth" on this machine to '
        "log in again.",
    )
    assert "wrapped_key_share" not in response.json()


def test_a_copied_token_does_not_work_from_another_device(account, key):
    token = _user_token(account, make_device(account.organisation, key, account.member))
    thief = DeviceKey()

    response = _get(
        BOOTSTRAP, "User", token.token, thief.proof("GET", HOST_URL + BOOTSTRAP, token.token)
    )

    _refused(
        response,
        'This token is pinned to the device "Nimish\'s MacBook Pro". The request '
        "was signed by a different device.",
    )


def test_a_proof_cannot_be_replayed(account, key):
    token = _user_token(account, make_device(account.organisation, key, account.member))
    proof = key.proof("GET", HOST_URL + BOOTSTRAP, token.token)

    assert _get(BOOTSTRAP, "User", token.token, proof).status_code == 200
    replay = _get(BOOTSTRAP, "User", token.token, proof)

    _refused(replay, "The device proof was rejected (it was already used).")
    fresh = key.proof("GET", HOST_URL + BOOTSTRAP, token.token)
    assert _get(BOOTSTRAP, "User", token.token, fresh).status_code == 200


@pytest.mark.parametrize("offset", [-121, 121, -3600, 3600])
def test_a_proof_from_a_clock_that_is_off_is_refused(account, key, offset):
    token = _user_token(account, make_device(account.organisation, key, account.member))
    issued = int(timezone.now().timestamp()) + offset
    proof = key.proof("GET", HOST_URL + BOOTSTRAP, token.token, claims={"iat": issued})

    _refused(
        _get(BOOTSTRAP, "User", token.token, proof),
        "The device proof is too old or from the future. Check this machine's clock.",
    )


@pytest.mark.parametrize("offset", [-100, 100])
def test_a_proof_from_a_clock_that_is_a_little_off_is_accepted(account, key, offset):
    token = _user_token(account, make_device(account.organisation, key, account.member))
    issued = int(timezone.now().timestamp()) + offset
    proof = key.proof("GET", HOST_URL + BOOTSTRAP, token.token, claims={"iat": issued})

    assert _get(BOOTSTRAP, "User", token.token, proof).status_code == 200


def test_a_proof_for_another_token_is_refused(account, key):
    device = make_device(account.organisation, key, account.member)
    token = _user_token(account, device)
    other = _user_token(account, device, value="ee" * 32)

    proof = key.proof("GET", HOST_URL + BOOTSTRAP, other.token)

    _refused(
        _get(BOOTSTRAP, "User", token.token, proof),
        "The device proof was rejected (it was signed for another token).",
    )


def test_a_proof_for_another_method_is_refused(account, key):
    token = _user_token(account, make_device(account.organisation, key, account.member))
    proof = key.proof("POST", HOST_URL + BOOTSTRAP, token.token)

    _refused(
        _get(BOOTSTRAP, "User", token.token, proof),
        "The device proof was rejected (it was signed for another request method).",
    )


def test_a_proof_for_another_address_is_refused(account, key):
    token = _user_token(account, make_device(account.organisation, key, account.member))
    proof = key.proof("GET", HOST_URL + "/service/v1/apps/", token.token)

    _refused(
        _get(BOOTSTRAP, "User", token.token, proof),
        "The device proof was rejected (it was signed for another address).",
    )


@pytest.mark.parametrize(
    "request_path,signed_path",
    [
        # The CLI signs the address it calls, under /service.
        ("/service/secrets/tokens/", "/service/secrets/tokens/"),
        # A proxy that strips the prefix before the backend sees the request.
        ("/secrets/tokens/", "/service/secrets/tokens/"),
        # A client that reaches the backend without the prefix.
        ("/secrets/tokens/", "/secrets/tokens/"),
        ("/service/secrets/tokens/", "/secrets/tokens/"),
    ],
)
def test_the_address_matches_with_and_without_the_service_prefix(
    account, key, request_path, signed_path
):
    token = _user_token(account, make_device(account.organisation, key, account.member))
    proof = key.proof("GET", HOST_URL + signed_path, token.token)

    assert _get(request_path, "User", token.token, proof).status_code == 200


def test_a_pinned_token_works_on_the_public_api(account, key):
    token = _user_token(account, make_device(account.organisation, key, account.member))

    for path in ("/v1/apps/", "/public/v1/apps/", "/service/public/v1/apps/"):
        signed = "/service/public/v1/apps/" if "public" in path else "/v1/apps/"
        proof = key.proof("GET", "https://api.example.com" + signed, token.token)
        response = _get(path, "User", token.token, proof)
        assert response.status_code == 200, (path, response.content)

    _refused(_get("/v1/apps/", "User", token.token))


def test_the_proof_is_checked_before_anything_else_is_looked_up(account, key):
    """A copied token learns nothing: not whether an app exists, not whether
    an environment does."""
    token = _user_token(account, make_device(account.organisation, key, account.member))
    probe = "/v1/secrets/?app_id=00000000-0000-0000-0000-000000000000&env=production"

    pinned = _get(probe, "User", token.token)
    unpinned = _get(probe, "User", _user_token(account, value="ff" * 32).token)

    _refused(pinned)
    assert unpinned.status_code == 404


def test_an_expired_or_deleted_pinned_token_is_refused_as_before(account, key):
    device = make_device(account.organisation, key, account.member)
    expired = _user_token(
        account, device, value="a1" * 32, expires_at=timezone.now() - timedelta(seconds=1)
    )
    deleted = _user_token(account, device, value="a2" * 32, deleted_at=timezone.now())

    for token in (expired, deleted):
        proof = key.proof("GET", HOST_URL + BOOTSTRAP, token.token)
        for response in (
            _get(BOOTSTRAP, "User", token.token, proof),
            _get(BOOTSTRAP, "User", token.token),
        ):
            assert response.status_code == 401
            assert response.json() == {"error": EXPIRED}


def test_an_unknown_token_with_a_proof_is_refused_as_before(account, key):
    proof = key.proof("GET", HOST_URL + BOOTSTRAP, "ab" * 32)

    response = _get(BOOTSTRAP, "User", "ab" * 32, proof)

    assert response.status_code == 401
    assert response.json() == {"error": EXPIRED}


# ---------------------------------------------------------------------------
# Tokens that are not pinned
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "proof",
    [
        None,
        "",
        "garbage",
        "a.b.c",
        "x" * 5000,
        "one.two.three, four.five.six",
    ],
)
def test_a_token_without_a_device_ignores_any_proof(account, proof):
    token = _user_token(account)

    response = _get(BOOTSTRAP, "User", token.token, proof)

    assert response.status_code == 200, response.content
    assert "detail" not in response.json()


def test_a_token_without_a_device_ignores_a_valid_proof_too(account, key):
    token = _user_token(account)
    proof = key.proof("GET", HOST_URL + BOOTSTRAP, token.token)

    assert _get(BOOTSTRAP, "User", token.token, proof).status_code == 200
    # Nothing is remembered for it either: the same header works again.
    assert _get(BOOTSTRAP, "User", token.token, proof).status_code == 200
    assert not [k for k in cache._cache if "webauth:jti:" in k]


def test_an_unpinned_service_account_token_ignores_any_proof(account, key):
    token = _service_account_token(account)

    for proof in (None, "garbage", key.proof("POST", HOST_URL + "/other/", "x")):
        assert _get(BOOTSTRAP, "ServiceAccount", token.token, proof).status_code == 200


def test_other_401s_keep_their_shape(account):
    """Only a refused proof carries `detail`; every other 401 is unchanged."""
    response = _get(BOOTSTRAP, "User", "ab" * 32)

    assert response.status_code == 401
    assert response.json() == {"error": EXPIRED}


# ---------------------------------------------------------------------------
# Service account tokens
# ---------------------------------------------------------------------------


def test_a_pinned_service_account_token_works_with_a_proof(account, key):
    token = _service_account_token(
        account, make_device(account.organisation, key, account.member)
    )

    response = _get(
        BOOTSTRAP,
        "ServiceAccount",
        token.token,
        key.proof("GET", HOST_URL + "/service" + BOOTSTRAP, token.token),
    )

    assert response.status_code == 200, response.content
    assert response.json()["account_id"] == str(token.service_account_id)
    token.refresh_from_db()
    assert token.last_used_at is not None


def test_a_pinned_service_account_token_without_a_proof_is_refused(account, key):
    token = _service_account_token(
        account, make_device(account.organisation, key, account.member)
    )

    response = _get(BOOTSTRAP, "ServiceAccount", token.token)

    message = _refused(response)
    assert message.startswith('This token is pinned to the device "Nimish\'s MacBook Pro"')
    token.refresh_from_db()
    # Refused before the token is treated as used.
    assert token.last_used_at is None


def test_a_pinned_service_account_token_refuses_another_device_and_replays(account, key):
    token = _service_account_token(
        account, make_device(account.organisation, key, account.member)
    )
    url = HOST_URL + BOOTSTRAP

    _refused(
        _get(BOOTSTRAP, "ServiceAccount", token.token, DeviceKey().proof("GET", url, token.token)),
        'This token is pinned to the device "Nimish\'s MacBook Pro". The request '
        "was signed by a different device.",
    )
    proof = key.proof("GET", url, token.token)
    assert _get(BOOTSTRAP, "ServiceAccount", token.token, proof).status_code == 200
    _refused(
        _get(BOOTSTRAP, "ServiceAccount", token.token, proof),
        "The device proof was rejected (it was already used).",
    )


def test_a_pinned_service_account_token_works_on_the_public_api(account, key):
    token = _service_account_token(
        account, make_device(account.organisation, key, account.member)
    )
    proof = key.proof("GET", "https://api.example.com/v1/apps/", token.token)

    assert _get("/v1/apps/", "ServiceAccount", token.token, proof).status_code == 200
    _refused(_get("/v1/apps/", "ServiceAccount", token.token))


def test_a_proof_for_a_personal_token_does_not_carry_to_a_service_account_token(
    account, key
):
    device = make_device(account.organisation, key, account.member)
    personal = _user_token(account, device)
    service = _service_account_token(account, device)
    proof = key.proof("GET", HOST_URL + BOOTSTRAP, personal.token)

    _refused(
        _get(BOOTSTRAP, "ServiceAccount", service.token, proof),
        "The device proof was rejected (it was signed for another token).",
    )


# ---------------------------------------------------------------------------
# The cache, the query count and Agent tokens
# ---------------------------------------------------------------------------


def test_a_pinned_token_is_refused_while_the_cache_cannot_be_reached(account, key):
    from unittest.mock import patch

    token = _user_token(account, make_device(account.organisation, key, account.member))
    proof = key.proof("GET", HOST_URL + BOOTSTRAP, token.token)

    class _Unreachable:
        def add(self, *args, **kwargs):
            raise ConnectionError("Error 111 connecting to redis:6379.")

    with patch("api.utils.device_proof.cache", _Unreachable()):
        response = _get(BOOTSTRAP, "User", token.token, proof)
        unpinned = _get(BOOTSTRAP, "User", _user_token(account, value="ff" * 32).token)

    _refused(
        response,
        "The device proof was rejected (it could not be checked for reuse, try "
        "again shortly).",
    )
    # A token that is not pinned does not depend on the cache for this.
    assert unpinned.status_code == 200


def _queries(kind, token, proof=None):
    client = Client()
    with CaptureQueriesContext(connection) as captured:
        response = _get(BOOTSTRAP, kind, token.token, proof, client=client)
    assert response.status_code == 200, response.content
    return len(captured)


def test_checking_the_pin_adds_no_query(account, key):
    device = make_device(account.organisation, key, account.member)
    plain = _user_token(account, value="b1" * 32)
    pinned = _user_token(account, device, value="b2" * 32)
    plain_service = _service_account_token(account, value="b3" * 32)

    url = HOST_URL + BOOTSTRAP
    assert _queries("User", pinned, key.proof("GET", url, pinned.token)) == _queries(
        "User", plain
    )

    pinned_service = ServiceAccountToken.objects.create(
        service_account=plain_service.service_account,
        name="pinned",
        identity_key="bb" * 32,
        token="b4" * 32,
        wrapped_key_share="cc" * 32,
        created_by=account.member,
        device=device,
    )
    assert _queries(
        "ServiceAccount", pinned_service, key.proof("GET", url, pinned_service.token)
    ) == _queries("ServiceAccount", plain_service)


def test_the_token_and_its_device_are_loaded_in_one_query(account, key):
    from api.utils.rest import get_live_token

    token = _user_token(account, make_device(account.organisation, key, account.member))

    with CaptureQueriesContext(connection) as captured:
        live = get_live_token(f"Bearer User {token.token}")
        assert live.device.public_key == key.public_hex

    assert len(captured) == 1


def test_an_agent_token_is_never_asked_for_a_proof(db, key):
    """Agent sign-in is not pinned: with a proof header or without, an Agent
    token is treated the same."""
    from tests.api.agents.test_runtime_authorization import _runtime

    runtime = _runtime("device-proof", ["read"])
    authorization = f"Bearer {runtime['bearer_token']}"

    statuses = set()
    for proof in (None, "garbage", key.proof("GET", HOST_URL + "/v1/agents/identity/", "x")):
        extra = {"HTTP_DPOP": proof} if proof is not None else {}
        response = Client().get(
            "/v1/agents/identity/", HTTP_AUTHORIZATION=authorization, **extra
        )
        statuses.add(response.status_code)
        assert "detail" not in response.json()

    assert statuses == {200}
    assert not [k for k in cache._cache if "webauth:jti:" in k]


def test_agent_tokens_cannot_be_pinned():
    assert not any(field.name == "device" for field in AgentToken._meta.get_fields())
    assert {field.name for field in UserToken._meta.get_fields()} >= {"device"}
    assert {field.name for field in ServiceAccountToken._meta.get_fields()} >= {"device"}


def test_a_token_that_does_not_exist_keeps_the_bearer_challenge(account):
    """Only a refused proof names the DPoP scheme. A token that is gone
    answers as it always did, so a client still reads it as final."""
    response = _get(BOOTSTRAP, "User", "0" * 64)

    assert response.status_code == 401, response.content
    assert response["WWW-Authenticate"] == "Bearer"
    assert "detail" not in response.json()
