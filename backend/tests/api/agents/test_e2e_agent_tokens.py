"""A token for an Agent whose key the server does not hold is made in a
browser. The server is sent its digest, the wrapped key share and a signature
by the Agent's key, and never the token."""

import json
from types import SimpleNamespace

import pytest
from django.core.cache import cache
from django.test import Client
from rest_framework.test import APIClient

from api.models import (
    Agent,
    AgentMembership,
    AgentToken,
    AgentWorkflow,
    AgentWorkflowMembership,
    AuditEvent,
    Device,
    Organisation,
)
from api.utils import webauth
from api.utils.agents import hash_agent_token_lookup
from api.utils.rest import get_agent_token
from backend.graphene.agents.mutations import GrantAgentWorkflowMutation
from tests.webauth_fixtures import LINK_KEY, DeviceKey, open_body

from .agent_keys import (
    add_member,
    agent_key_from_token,
    create_agent,
    execute,
    new_keyring,
    sign,
    token_material,
)
from .custom_connections import (
    SECRETS,
    custom_connection,
    fetch_config,
    info,
    open_as_proxy,
    use_test_server_keypair,
)


ERROR = "Invalid Agent token material"
CREATE_TOKEN = """
mutation(
  $agentId: ID!, $workflowId: ID!, $name: String!, $expiresAt: String,
  $tokenDigest: String!, $identityKey: String!, $wrappedKeyShare: String!,
  $signature: String!, $pinSessionId: ID, $pinSessionKey: String
) {
  createAgentToken(
    agentId: $agentId, workflowId: $workflowId, name: $name, expiresAt: $expiresAt,
    tokenDigest: $tokenDigest, identityKey: $identityKey,
    wrappedKeyShare: $wrappedKeyShare, signature: $signature,
    pinSessionId: $pinSessionId, pinSessionKey: $pinSessionKey
  ) {
    token { id name expiresAt workflow { id } device { id } }
  }
}
"""
MINT = """
mutation($agentId: ID!, $workflowId: ID!) {
  mintAgentToken(agentId: $agentId, workflowId: $workflowId, name: "server") {
    minted { fullToken token { id } }
  }
}
"""


@pytest.fixture
def lab(db, monkeypatch):
    """An Agent whose key only its members hold: the developer who made it
    and the Owner. It has a second Workflow the developer is not assigned to."""

    use_test_server_keypair(monkeypatch)
    cache.clear()
    organisation = Organisation.objects.create(
        name="Agent tokens", identity_key="00" * 32, plan=Organisation.PRO_PLAN
    )
    space = SimpleNamespace(
        organisation=organisation,
        owner=add_member(organisation, "owner", managed_key="owner"),
        developer=add_member(organisation, "developer"),
        other=add_member(organisation, "other"),
    )
    space.agent, space.workflow, space.keyring = create_agent(
        space.developer, space.owner
    )
    space.second = AgentWorkflow.objects.create(
        organisation=organisation, agent=space.agent, name="Second"
    )
    yield space
    cache.clear()


def _variables(lab, material, workflow=None, **changes):
    return {
        "agentId": str(lab.agent.id),
        "workflowId": str((workflow or lab.workflow).id),
        "name": "laptop",
        "tokenDigest": material.token_digest,
        "identityKey": material.identity_key,
        "wrappedKeyShare": material.wrapped_key_share,
        "signature": material.signature,
        **changes,
    }


def _create(lab, member, material, workflow=None, **changes):
    return execute(member, CREATE_TOKEN, **_variables(lab, material, workflow, **changes))


def _refused(result, message=ERROR):
    assert result.errors, result.data
    assert [error.message for error in result.errors] == [message]


def _resigned(lab, material, workflow=None, **changes):
    """The material with members changed and a signature that covers them."""

    values = {
        "token_digest": material.token_digest,
        "identity_key": material.identity_key,
        "wrapped_key_share": material.wrapped_key_share,
        **changes,
    }
    signature = sign(
        lab.keyring,
        f"{(workflow or lab.workflow).id}:{values['token_digest']}:"
        f"{values['identity_key']}:{values['wrapped_key_share']}",
    )
    return SimpleNamespace(**values, signature=signature)


# --- A token made in the browser ----------------------------------------------


def test_a_browser_made_token_is_stored_by_its_digest_and_authenticates(lab):
    material = token_material(lab.keyring, lab.workflow.id)

    result = _create(lab, lab.developer, material)

    assert result.errors is None, result.errors
    created = result.data["createAgentToken"]["token"]
    assert created["name"] == "laptop"
    assert created["workflow"] == {"id": str(lab.workflow.id)}
    assert created["device"] is None
    token = AgentToken.objects.get(id=created["id"])
    assert token.token == material.token_digest == hash_agent_token_lookup(material.token)
    assert token.identity_key == lab.keyring.kx_public_key
    assert token.wrapped_key_share == material.wrapped_key_share
    assert str(token.created_by_id) == str(lab.developer.id)
    # The token works as one the server minted does.
    authenticated = get_agent_token(material.bearer)
    assert authenticated is not None and str(authenticated.id) == str(token.id)
    # With the server's share it rebuilds the Agent's key, and nothing else does.
    assert agent_key_from_token(material.full_token, token.wrapped_key_share) == (
        lab.keyring.kx_public_key,
        lab.keyring.kx_private_key,
    )


def test_a_custom_connections_sealed_value_opens_with_a_browser_made_key(lab):
    lab.member = lab.owner
    connection = custom_connection(lab)
    GrantAgentWorkflowMutation.mutate(
        None, info(lab.owner), workflow_id=lab.workflow.id, connection_id=connection.id
    )
    material = token_material(lab.keyring, lab.workflow.id)
    assert _create(lab, lab.owner, material).errors is None
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=material.bearer)

    payload = fetch_config(client, lab.workflow)

    [granted] = payload["connections"]
    assert open_as_proxy(material.full_token, payload, granted)["fields"] == SECRETS


def test_an_owner_who_holds_the_key_makes_a_token_for_any_workflow(lab):
    material = token_material(lab.keyring, lab.second.id)

    result = _create(lab, lab.owner, material, workflow=lab.second)

    assert result.errors is None, result.errors
    assert str(get_agent_token(material.bearer).workflow_id) == str(lab.second.id)


def test_an_expiry_is_kept(lab):
    material = token_material(lab.keyring, lab.workflow.id)

    result = _create(lab, lab.developer, material, expiresAt="2099-01-01T00:00:00Z")

    assert result.errors is None, result.errors
    token = AgentToken.objects.get(token=material.token_digest)
    assert token.expires_at.isoformat() == "2099-01-01T00:00:00+00:00"


def test_creating_a_token_is_audited_without_its_material(lab):
    material = token_material(lab.keyring, lab.workflow.id)

    assert _create(lab, lab.developer, material).errors is None

    [event] = AuditEvent.objects.filter(
        resource_id=str(lab.agent.id), description__contains="token 'laptop'"
    )
    assert material.token_digest not in json.dumps(
        [event.resource_metadata, event.new_values, event.description], default=str
    )


# --- What is refused ------------------------------------------------------------


def test_a_signature_by_another_key_is_refused(lab):
    material = token_material(lab.keyring, lab.workflow.id)
    forged = sign(
        new_keyring(),
        f"{lab.workflow.id}:{material.token_digest}:{material.identity_key}:"
        f"{material.wrapped_key_share}",
    )

    _refused(_create(lab, lab.developer, material, signature=forged))
    assert not AgentToken.objects.exists()


def test_material_signed_with_the_keys_of_another_agent_is_refused(lab):
    _, _, other_keyring = create_agent(lab.developer, name="Other")

    # Correct in itself, for another Agent.
    _refused(
        _create(lab, lab.developer, token_material(other_keyring, lab.workflow.id))
    )
    assert not AgentToken.objects.exists()


def test_a_signature_for_another_workflow_does_not_carry_over(lab):
    material = token_material(lab.keyring, lab.second.id)

    # The Owner signed for the second Workflow; the first is asked for.
    _refused(_create(lab, lab.owner, material, workflow=lab.workflow))
    assert not AgentToken.objects.exists()
    assert _create(lab, lab.owner, material, workflow=lab.second).errors is None


@pytest.mark.parametrize(
    "member, value",
    [
        ("tokenDigest", "ff" * 32),
        ("identityKey", "ab" * 32),
        ("wrappedKeyShare", "cd" * 104),
    ],
)
def test_material_changed_after_it_was_signed_is_refused(lab, member, value):
    material = token_material(lab.keyring, lab.workflow.id)

    _refused(_create(lab, lab.developer, material, **{member: value}))
    assert not AgentToken.objects.exists()


@pytest.mark.parametrize("signature", ["", "not-hex", "ab", "zz" * 64, "ab" * 64])
def test_a_malformed_signature_is_refused(lab, signature):
    material = token_material(lab.keyring, lab.workflow.id)

    _refused(_create(lab, lab.developer, material, signature=signature))
    assert not AgentToken.objects.exists()


@pytest.mark.parametrize(
    "digest",
    ["", "ab" * 31, "ab" * 33, "AB" * 32, "zz" * 32, "ab" * 31 + "a "],
    ids=["empty", "short", "long", "upper case", "not hex", "padded"],
)
def test_a_digest_that_is_not_64_lower_case_hex_is_refused_even_when_signed(lab, digest):
    material = _resigned(
        lab, token_material(lab.keyring, lab.workflow.id), token_digest=digest
    )

    _refused(_create(lab, lab.developer, material))
    assert not AgentToken.objects.exists()


@pytest.mark.parametrize(
    "share",
    ["", "zz" * 104, "abc", "ab" * 204, "ab cd"],
    ids=["empty", "not hex", "odd length", "longer than the column", "spaced"],
)
def test_a_key_share_that_is_not_hex_that_fits_is_refused_even_when_signed(lab, share):
    material = _resigned(
        lab, token_material(lab.keyring, lab.workflow.id), wrapped_key_share=share
    )

    _refused(_create(lab, lab.developer, material))
    assert not AgentToken.objects.exists()


def test_the_longest_key_share_that_fits_is_accepted(lab):
    material = _resigned(
        lab, token_material(lab.keyring, lab.workflow.id), wrapped_key_share="ab" * 203
    )

    assert _create(lab, lab.developer, material).errors is None
    assert AgentToken.objects.get().wrapped_key_share == "ab" * 203


def test_an_identity_key_that_is_not_the_agents_is_refused_even_when_signed(lab):
    # Signed by the Agent's key, but the row would carry a foreign key.
    material = _resigned(
        lab,
        token_material(lab.keyring, lab.workflow.id),
        identity_key=new_keyring().kx_public_key,
    )

    _refused(_create(lab, lab.developer, material))
    # Nor the Agent's signing key in place of its key exchange key.
    material = _resigned(
        lab,
        token_material(lab.keyring, lab.workflow.id),
        identity_key=lab.keyring.public_key,
    )
    _refused(_create(lab, lab.developer, material))
    assert not AgentToken.objects.exists()


def test_a_digest_already_in_use_is_refused(lab):
    material = token_material(lab.keyring, lab.workflow.id)
    assert _create(lab, lab.developer, material).errors is None

    _refused(
        _create(lab, lab.developer, material, name="again"),
        "This token already exists. Make a new one and try again.",
    )
    # A retired token keeps its digest too.
    AgentToken.objects.get().delete()
    _refused(
        _create(lab, lab.developer, material, name="again"),
        "This token already exists. Make a new one and try again.",
    )
    assert AgentToken.objects.count() == 1


# --- The same guards as a token the server mints --------------------------------


def test_a_member_who_cannot_reach_the_workflow_creates_nothing(lab):
    material = token_material(lab.keyring, lab.second.id)

    # The developer is assigned to the first Workflow only.
    _refused(
        _create(lab, lab.developer, material, workflow=lab.second),
        "You don't have permission to read this Workflow",
    )
    # Not assigned to the Agent at all.
    _refused(
        _create(lab, lab.other, token_material(lab.keyring, lab.workflow.id)),
        "You don't have permission to read this Workflow",
    )
    assert not AgentToken.objects.exists()


def test_the_callers_permission_is_checked_before_the_material(lab):
    reader = add_member(
        lab.organisation,
        "reader",
        permissions={
            "permissions": {"Agents": ["read"]},
            "agent_permissions": {"AgentWorkflows": ["read"], "AgentTokens": ["read"]},
        },
    )
    membership = AgentMembership.objects.create(agent=lab.agent, member=reader)
    AgentWorkflowMembership.objects.create(
        workflow=lab.workflow, agent_membership=membership
    )
    material = token_material(lab.keyring, lab.workflow.id)

    for signature in (material.signature, "not-hex"):
        _refused(
            _create(lab, reader, material, signature=signature),
            "You don't have permission to create AgentTokens",
        )
    assert not AgentToken.objects.exists()


def test_a_disabled_or_deleted_agent_takes_no_token(lab):
    material = token_material(lab.keyring, lab.workflow.id)
    Agent.objects.filter(id=lab.agent.id).update(status=Agent.DISABLED)

    _refused(_create(lab, lab.owner, material), "Agent not found")
    assert not AgentToken.objects.exists()


def test_a_workflow_of_another_agent_is_not_found(lab):
    _, other_workflow, _ = create_agent(lab.owner, name="Other")
    material = token_material(lab.keyring, other_workflow.id)

    _refused(
        _create(lab, lab.owner, material, workflow=other_workflow),
        "Agent Workflow not found",
    )


def test_a_member_removed_while_the_token_is_made_creates_nothing(lab, monkeypatch):
    material = token_material(lab.keyring, lab.workflow.id)
    membership = AgentMembership.objects.get(agent=lab.agent, member=lab.developer)
    real = webauth.session_for_pin

    def removed_meanwhile(*arguments):
        # After the mutation's own checks, before the token is written.
        membership.delete()
        return real(*arguments)

    monkeypatch.setattr(webauth, "session_for_pin", removed_meanwhile)

    _refused(
        _create(lab, lab.developer, material),
        "You no longer have access to this Workflow",
    )
    assert not AgentToken.objects.exists()


# --- Device pinning ---------------------------------------------------------------


def _open(device_key=None):
    fields = webauth.validate_open_request(open_body(device_key))
    session, _ = webauth.open_session(fields, "203.0.113.7")
    return session["id"]


def _create_in_browser(lab, member, material, **pin):
    client = Client()
    client.force_login(member.user)
    response = client.post(
        "/graphql/",
        data=json.dumps(
            {"query": CREATE_TOKEN, "variables": _variables(lab, material, **pin)}
        ),
        content_type="application/json",
    )
    assert response.status_code in (200, 400), response.content
    return response.json()


def test_a_browser_made_token_is_pinned_to_the_device_behind_the_login(lab):
    key = DeviceKey()
    session_id = _open(key)
    material = token_material(lab.keyring, lab.workflow.id)

    body = _create_in_browser(
        lab, lab.developer, material, pinSessionId=session_id, pinSessionKey=LINK_KEY
    )

    assert "errors" not in body, body
    token = AgentToken.objects.get(id=body["data"]["createAgentToken"]["token"]["id"])
    device = Device.objects.get()
    assert token.device_id == device.id
    assert device.public_key == key.public_hex
    assert str(device.created_by_id) == str(lab.developer.id)
    assert body["data"]["createAgentToken"]["token"]["device"] == {"id": str(device.id)}
    assert webauth.session_state(session_id)[0] == "pending"


@pytest.mark.parametrize(
    "pin, code",
    [
        ({"pinSessionId": "x" * 22}, "WEBAUTH_PIN_ARGUMENTS"),
        ({"pinSessionKey": LINK_KEY}, "WEBAUTH_PIN_ARGUMENTS"),
    ],
)
def test_a_pin_that_cannot_be_made_creates_no_token(lab, pin, code):
    material = token_material(lab.keyring, lab.workflow.id)

    body = _create_in_browser(lab, lab.developer, material, **pin)

    assert body["errors"][0]["extensions"]["code"] == code
    assert not AgentToken.objects.exists()


def test_a_pin_to_a_login_without_a_device_creates_no_token(lab):
    material = token_material(lab.keyring, lab.workflow.id)

    body = _create_in_browser(
        lab, lab.developer, material, pinSessionId=_open(None), pinSessionKey=LINK_KEY
    )

    assert body["errors"][0]["extensions"]["code"] == "WEBAUTH_NO_DEVICE"
    assert not AgentToken.objects.exists()
    assert not Device.objects.exists()


def test_refused_material_makes_no_device_either(lab):
    material = token_material(lab.keyring, lab.workflow.id)

    body = _create_in_browser(
        lab,
        lab.developer,
        material,
        signature="ab" * 64,
        pinSessionId=_open(DeviceKey()),
        pinSessionKey=LINK_KEY,
    )

    assert body["errors"][0]["message"] == ERROR
    assert not AgentToken.objects.exists()
    assert not Device.objects.exists()


# --- The server mints only with a copy of the key (R6) --------------------------


def test_the_server_cannot_mint_for_an_agent_whose_key_it_does_not_hold(lab):
    result = execute(
        lab.owner, MINT, agentId=str(lab.agent.id), workflowId=str(lab.workflow.id)
    )

    _refused(
        result,
        "This Agent's key is not held by the server. Create its tokens in the Console.",
    )
    assert not AgentToken.objects.exists()


def test_the_server_still_mints_for_an_agent_whose_key_it_holds(lab):
    agent, workflow, keyring = create_agent(lab.owner, name="Server held", server=True)

    result = execute(
        lab.owner, MINT, agentId=str(agent.id), workflowId=str(workflow.id)
    )

    assert result.errors is None, result.errors
    full_token = result.data["mintAgentToken"]["minted"]["fullToken"]
    token = AgentToken.objects.get(workflow=workflow)
    assert token.token == hash_agent_token_lookup(full_token.split(":")[2])
    assert agent_key_from_token(full_token, token.wrapped_key_share) == (
        keyring.kx_public_key,
        keyring.kx_private_key,
    )
    # Its members can still make one in the browser.
    material = token_material(keyring, workflow.id)
    created = execute(
        lab.owner,
        CREATE_TOKEN,
        agentId=str(agent.id),
        workflowId=str(workflow.id),
        name="browser",
        tokenDigest=material.token_digest,
        identityKey=material.identity_key,
        wrappedKeyShare=material.wrapped_key_share,
        signature=material.signature,
    )
    assert created.errors is None, created.errors
