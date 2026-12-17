"""Keys, a token and a secret made by the Console's browser code, opened here.

``tests/fixtures/browser_agent_keys.json`` is written by the frontend's
``utils/crypto/agents.ts``; the CLI opens the same file.
"""

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from api.utils.agents import _checked_token_material, hash_agent_token_lookup
from api.utils.crypto import (
    blake2b_digest,
    decrypt_asymmetric,
    ed25519_pk_to_kx,
    ed25519_to_kx,
    env_keypair,
)
from tests.api.agents.agent_keys import agent_key_from_token

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[2] / "fixtures" / "browser_agent_keys.json").read_text()
)
AGENT = FIXTURE["agentKeyring"]
MATERIAL = FIXTURE["tokenMaterial"]


def _workflow():
    return SimpleNamespace(
        id=FIXTURE["workflowId"],
        agent=SimpleNamespace(identity_key=AGENT["publicKey"]),
    )


def _material(**changes):
    return {
        "token_digest": MATERIAL["tokenDigest"],
        "identity_key": MATERIAL["identityKey"],
        "wrapped_key_share": MATERIAL["wrappedKeyShare"],
        "signature": MATERIAL["signature"],
        **changes,
    }


def test_a_member_opens_their_copy_of_the_keyring():
    member = FIXTURE["member"]
    kx_public, kx_private = ed25519_to_kx(member["publicKey"], member["privateKey"])
    assert json.loads(decrypt_asymmetric(FIXTURE["memberCopy"], kx_private, kx_public)) == AGENT


def test_the_server_opens_its_copy_of_the_keyring():
    server = FIXTURE["server"]
    opened = json.loads(
        decrypt_asymmetric(FIXTURE["serverCopy"], server["privateKey"], server["publicKey"])
    )
    assert opened == AGENT


@pytest.mark.django_db
def test_the_server_accepts_the_browsers_token_material():
    digest, identity_key, share = _checked_token_material(_workflow(), _material())
    assert digest == hash_agent_token_lookup(FIXTURE["token"].split(":")[2])
    assert identity_key == ed25519_pk_to_kx(AGENT["publicKey"]) == FIXTURE["token"].split(":")[3]
    assert share == MATERIAL["wrappedKeyShare"]


@pytest.mark.django_db
@pytest.mark.parametrize(
    "changes",
    [
        {"signature": MATERIAL["signature"][:-2] + ("00" if MATERIAL["signature"][-2:] != "00" else "01")},
        {"token_digest": "0" * 64},
        {"wrapped_key_share": MATERIAL["wrappedKeyShare"][:-2] + "00"},
    ],
)
def test_the_server_refuses_material_the_signature_does_not_cover(changes):
    with pytest.raises(ValueError, match="Invalid Agent token material"):
        _checked_token_material(_workflow(), _material(**changes))


@pytest.mark.django_db
def test_the_signature_is_for_one_workflow():
    other = _workflow()
    other.id = "00000000-0000-4000-8000-000000000000"
    with pytest.raises(ValueError, match="Invalid Agent token material"):
        _checked_token_material(other, _material())


def test_the_token_rebuilds_the_agents_key_and_opens_an_environment():
    kx_public, kx_private = agent_key_from_token(
        FIXTURE["token"], MATERIAL["wrappedKeyShare"]
    )
    assert (kx_public, kx_private) == ed25519_to_kx(AGENT["publicKey"], AGENT["privateKey"])

    environment = FIXTURE["environment"]
    seed = decrypt_asymmetric(environment["wrappedSeed"], kx_private, kx_public)
    salt = decrypt_asymmetric(environment["wrappedSalt"], kx_private, kx_public)
    assert (seed, salt) == (environment["seed"], environment["salt"])

    public_key, private_key = env_keypair(seed)
    assert public_key == environment["identityKey"]

    secret = FIXTURE["secret"]
    assert blake2b_digest(secret["key"], salt) == secret["keyDigest"]
    assert decrypt_asymmetric(secret["encryptedKey"], private_key, public_key) == secret["key"]
    assert decrypt_asymmetric(secret["encryptedValue"], private_key, public_key) == secret["value"]
