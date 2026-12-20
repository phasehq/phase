"""Keys, a token and a secret made by the Console's browser code, opened here.

``tests/fixtures/browser_agent_keys.json`` is written by the frontend's
``utils/crypto/agents.ts``; the CLI opens the same file.
"""

import hashlib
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

FIXTURE_FILE = Path(__file__).resolve().parents[2] / "fixtures" / "browser_agent_keys.json"
FIXTURE = json.loads(
    FIXTURE_FILE.read_text()
)
AGENT = FIXTURE["agentKeyring"]
MATERIAL = FIXTURE["tokenMaterial"]


def _workflow():
    return SimpleNamespace(
        id="8b3f0c8e-6f0a-4d3e-9a55-2f7f5f0f6a11",
        agent=SimpleNamespace(identity_key=AGENT["publicKey"]),
    )


def test_the_file_is_the_one_the_frontend_and_the_cli_open():
    assert (
        hashlib.sha256(FIXTURE_FILE.read_bytes()).hexdigest()
        == "d4901034f94f45c20955c672e449b4c15272807aa0f8d73426e9b518fda8d194"
    )


def _material(**changes):
    return {
        "token_digest": MATERIAL["tokenDigest"],
        "identity_key": MATERIAL["identityKey"],
        "wrapped_key_share": MATERIAL["wrappedKeyShare"],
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
        {"identity_key": AGENT["publicKey"]},
        {"token_digest": "0" * 63},
        {"wrapped_key_share": MATERIAL["wrappedKeyShare"][:-2]},
    ],
)
def test_the_server_refuses_material_of_another_shape_or_key(changes):
    with pytest.raises(ValueError, match="Invalid Agent token material"):
        _checked_token_material(_workflow(), _material(**changes))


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
