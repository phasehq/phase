"""Agent tokens pinned to a device, with real rows: the proof an Agent
endpoint then asks for, and pinning one when it is minted from an approved CLI
login."""

import json
from unittest.mock import patch

import pytest
from django.core.cache import cache
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from api.models import AgentToken, AuditEvent, Device
from api.utils import webauth
from api.utils.rest import get_agent_token
from tests.api.agents.test_runtime_authorization import _runtime
from tests.webauth_fixtures import (
    LINK_KEY,
    OTHER_LINK_KEY,
    OTHER_SESSION_KEY,
    DeviceKey,
    make_device,
    open_body,
)

IDENTITY = "/v1/agents/identity/"
HOST_URL = "https://console.example.com"
PINNED = (
    'This token is pinned to the device "Nimish\'s MacBook Pro" and only works '
    'with the Phase CLI on that device. Run "phase auth" on this machine to '
    "log in again."
)

MINT = """
mutation Mint(
  $agentId: ID!, $workflowId: ID!, $name: String!, $expiresAt: String,
  $pinSessionId: ID, $pinSessionKey: String
) {
  mintAgentToken(
    agentId: $agentId, workflowId: $workflowId, name: $name, expiresAt: $expiresAt,
    pinSessionId: $pinSessionId, pinSessionKey: $pinSessionKey
  ) {
    minted {
      fullToken
      token { id name device { id name keyKind kind model chip os osVersion fingerprint } }
    }
  }
}
"""

MINT_AS_BEFORE = """
mutation Mint($agentId: ID!, $workflowId: ID!, $name: String!) {
  mintAgentToken(agentId: $agentId, workflowId: $workflowId, name: $name) {
    minted { fullToken token { id } }
  }
}
"""


@pytest.fixture(autouse=True)
def _clean_cache():
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def key():
    return DeviceKey()


@pytest.fixture
def runtime(db):
    return _runtime("agent-pin", ["read"])


@pytest.fixture
def browser(runtime):
    client = Client()
    client.force_login(runtime["member"].user)
    return client


def _value(runtime):
    # "Agent <value>": the value is what the Authorization header carries
    return runtime["bearer_token"].split(" ")[1]


def _pin_token(runtime, key):
    device = make_device(runtime["organisation"], key, runtime["member"])
    AgentToken.objects.filter(id=runtime["token"].id).update(device=device)
    return device


def _get(runtime, path=IDENTITY, proof=None, value=None):
    extra = {"HTTP_AUTHORIZATION": f"Bearer Agent {value or _value(runtime)}"}
    if proof is not None:
        extra["HTTP_DPOP"] = proof
    return Client().get(path, **extra)


def _refused(response, message=None):
    """A refused proof on an Agent endpoint: the Agent error envelope with its
    own code and the sentence that says what to do, and the DPoP challenge
    that tells it apart from a token that is gone."""
    assert response.status_code == 401, response.content
    assert response["WWW-Authenticate"] == 'DPoP error="invalid_dpop_proof"'
    error = response.json()["error"]
    assert set(error) == {"code", "message", "retryable", "details"}
    assert error["code"] == "device_proof_rejected"
    assert error["retryable"] is False
    if message is not None:
        assert error["message"] == message
    return error["message"]


def _graphql(client, query, variables):
    response = client.post(
        "/graphql/",
        data=json.dumps({"query": query, "variables": variables}),
        content_type="application/json",
    )
    assert response.status_code in (200, 400), response.content
    return response.json()


def _open(device_key=None, **overrides):
    fields = webauth.validate_open_request(open_body(device_key, **overrides))
    session, _ = webauth.open_session(fields, "203.0.113.7")
    return session["id"]


def _mint(browser, runtime, query=MINT, **pin):
    variables = {
        "agentId": str(runtime["agent"].id),
        "workflowId": str(runtime["workflow"].id),
        "name": "nimish@Nimishs-MacBook-Pro",
        **pin,
    }
    return _graphql(browser, query, variables)


def _pin(session_id, link_key=LINK_KEY):
    return {"pinSessionId": session_id, "pinSessionKey": link_key}


def _tokens(runtime):
    # This Agent's, without the one the fixture made
    return AgentToken.objects.filter(workflow__agent=runtime["agent"]).exclude(
        id=runtime["token"].id
    )


# ---------------------------------------------------------------------------
# A pinned Agent token on the Agent endpoints
# ---------------------------------------------------------------------------


def test_a_pinned_agent_token_works_with_a_proof_from_its_device(runtime, key):
    _pin_token(runtime, key)

    response = _get(runtime, proof=key.proof("GET", HOST_URL + IDENTITY, _value(runtime)))

    assert response.status_code == 200, response.content
    assert "detail" not in response.json()


def test_a_pinned_agent_token_without_a_proof_is_refused(runtime, key):
    _pin_token(runtime, key)

    _refused(_get(runtime), PINNED)


def test_a_copied_agent_token_does_not_work_from_another_device(runtime, key):
    _pin_token(runtime, key)
    other = DeviceKey()

    detail = _refused(
        _get(runtime, proof=other.proof("GET", HOST_URL + IDENTITY, _value(runtime)))
    )

    assert "signed by a different device" in detail


def test_a_proof_for_an_agent_token_cannot_be_replayed(runtime, key):
    _pin_token(runtime, key)
    proof = key.proof("GET", HOST_URL + IDENTITY, _value(runtime))

    assert _get(runtime, proof=proof).status_code == 200
    _refused(_get(runtime, proof=proof))


@pytest.mark.parametrize(
    "method, path, token",
    [
        ("POST", IDENTITY, None),
        ("GET", "/v1/agents/runtime/", None),
        ("GET", IDENTITY, "ff" * 32),
    ],
)
def test_a_proof_for_another_request_or_token_is_refused(runtime, key, method, path, token):
    _pin_token(runtime, key)

    _refused(
        _get(runtime, proof=key.proof(method, HOST_URL + path, token or _value(runtime)))
    )


def test_a_proof_made_for_a_personal_token_does_not_carry_to_an_agent_token(runtime, key):
    _pin_token(runtime, key)

    _refused(_get(runtime, proof=key.proof("GET", HOST_URL + IDENTITY, "aa" * 32)))


def test_a_pinned_agent_token_is_refused_on_the_secrets_api_without_a_proof(runtime, key):
    """The public secrets endpoints take an Agent token too, through the same
    check."""
    _pin_token(runtime, key)

    response = _get(runtime, path="/v1/secrets/?app_id=x&env=y")

    assert response.status_code == 401, response.content
    assert response["WWW-Authenticate"] == 'DPoP error="invalid_dpop_proof"'
    assert response.json() == {"error": PINNED, "code": "device_proof_rejected"}


def test_an_agent_token_that_is_gone_keeps_the_bearer_challenge(runtime, key):
    """Only a refused proof names the DPoP scheme. A token that no longer
    exists answers as it always did, with or without a proof."""
    _pin_token(runtime, key)
    AgentToken.objects.filter(id=runtime["token"].id).update(
        deleted_at="2026-01-01T00:00:00Z"
    )

    for proof in (None, key.proof("GET", HOST_URL + IDENTITY, _value(runtime))):
        response = _get(runtime, proof=proof)
        assert response.status_code == 401, response.content
        assert response["WWW-Authenticate"] == "Bearer"


def test_the_agent_token_and_its_device_are_loaded_in_one_query(runtime, key):
    _pin_token(runtime, key)

    with CaptureQueriesContext(connection) as captured:
        token = get_agent_token(f"Bearer Agent {_value(runtime)}")
        assert token.device.public_key == key.public_hex

    assert len(captured) == 1


# ---------------------------------------------------------------------------
# Pinning an Agent token when it is minted
# ---------------------------------------------------------------------------


def test_minting_with_a_pin_pins_the_token_to_the_device_behind_the_request(
    runtime, browser, key
):
    session_id = _open(key)

    body = _mint(browser, runtime, **_pin(session_id))

    assert "errors" not in body, body
    minted = body["data"]["mintAgentToken"]["minted"]
    token = AgentToken.objects.get(id=minted["token"]["id"])
    device = Device.objects.get()
    assert token.device_id == device.id
    assert str(device.organisation_id) == str(runtime["organisation"].id)
    assert str(device.created_by_id) == str(runtime["member"].id)
    assert device.public_key == key.public_hex
    assert minted["token"]["device"] == {
        "id": str(device.id),
        "name": device.name,
        "keyKind": device.key_kind,
        "kind": device.kind,
        "model": device.model,
        "chip": device.chip,
        "os": device.os,
        "osVersion": device.os_version,
        "fingerprint": key.fingerprint,
    }
    # The request is still there for the approval that follows
    assert webauth.session_state(session_id)[0] == "pending"


def test_the_minted_pinned_token_then_needs_a_proof_from_that_device(runtime, browser, key):
    body = _mint(browser, runtime, **_pin(_open(key)))
    value = body["data"]["mintAgentToken"]["minted"]["fullToken"].split(":")[2]

    _refused(_get(runtime, value=value))
    other = DeviceKey()
    _refused(_get(runtime, value=value, proof=other.proof("GET", HOST_URL + IDENTITY, value)))
    assert (
        _get(runtime, value=value, proof=key.proof("GET", HOST_URL + IDENTITY, value)).status_code
        == 200
    )


def test_minting_without_a_pin_is_as_before(runtime, browser, key):
    for query, pin in ((MINT, {}), (MINT, {"pinSessionId": None, "pinSessionKey": None}), (MINT_AS_BEFORE, {})):
        body = _mint(browser, runtime, query=query, **pin)
        assert "errors" not in body, body
        token = AgentToken.objects.get(id=body["data"]["mintAgentToken"]["minted"]["token"]["id"])
        assert token.device_id is None
        value = body["data"]["mintAgentToken"]["minted"]["fullToken"].split(":")[2]
        assert _get(runtime, value=value).status_code == 200
    assert Device.objects.count() == 0


@pytest.mark.parametrize("pin", [{"pinSessionId": "x" * 22}, {"pinSessionKey": LINK_KEY}])
def test_one_pin_argument_without_the_other_mints_nothing(runtime, browser, pin):
    body = _mint(browser, runtime, **pin)

    assert body["errors"][0]["extensions"]["code"] == "WEBAUTH_PIN_ARGUMENTS"
    assert not _tokens(runtime).exists()


def test_a_pin_to_a_request_without_a_device_mints_nothing(runtime, browser):
    body = _mint(browser, runtime, **_pin(_open(None)))

    assert body["errors"][0]["extensions"]["code"] == "WEBAUTH_NO_DEVICE"
    assert not _tokens(runtime).exists()
    assert Device.objects.count() == 0


def test_a_pin_with_another_key_or_to_a_missing_request_mints_nothing(runtime, browser, key):
    session_id = _open(key)

    for pin in (_pin(session_id, "cd" * 32), _pin("A" * 22)):
        body = _mint(browser, runtime, **pin)
        assert body.get("errors"), body

    assert not _tokens(runtime).exists()
    assert Device.objects.count() == 0


def test_the_device_and_the_agent_token_are_written_together_or_not_at_all(
    runtime, browser, key
):
    session_id = _open(key)

    with patch.object(AgentToken, "full_clean", side_effect=ValueError("no")):
        body = _mint(browser, runtime, **_pin(session_id))

    assert body.get("errors"), body
    assert not _tokens(runtime).exists()
    assert Device.objects.count() == 0


def test_someone_who_may_not_mint_cannot_pin_either(runtime, key):
    outsider = _runtime("agent-pin-outsider", ["read"])
    client = Client()
    client.force_login(outsider["member"].user)

    body = _mint(client, runtime, **_pin(_open(key)))

    assert body.get("errors"), body
    assert not _tokens(runtime).exists()
    assert Device.objects.count() == 0


def test_minting_a_pinned_agent_token_is_audited_with_its_device(runtime, browser, key):
    body = _mint(browser, runtime, **_pin(_open(key)))

    token_id = body["data"]["mintAgentToken"]["minted"]["token"]["id"]
    event = AuditEvent.objects.filter(resource_metadata__token_id=token_id).get()
    assert event.resource_metadata["device_id"] == str(Device.objects.get().id)


def test_the_same_device_pins_an_agent_token_and_a_personal_one_to_one_record(
    runtime, browser, key
):
    """One device key is one record in an organisation, whatever kind of
    token is pinned to it."""
    _mint(browser, runtime, **_pin(_open(key)))
    _mint(
        browser,
        runtime,
        **_pin(_open(key, session_key=OTHER_SESSION_KEY), OTHER_LINK_KEY),
    )

    assert Device.objects.count() == 1
    assert Device.objects.get().agent_tokens.count() == 2
