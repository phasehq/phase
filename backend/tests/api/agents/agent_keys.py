"""Agent keys, their copies and tokens, made the way the Console's browser code
makes them, and opened the way the CLI opens them."""

import hashlib
import json
from types import SimpleNamespace
from uuid import uuid4

from django.test import RequestFactory
from nacl.bindings import crypto_sign_keypair
from rest_framework.test import APIClient

from api.models import (
    Agent,
    AgentWorkflow,
    App,
    CustomUser,
    Environment,
    EnvironmentKey,
    OrganisationMember,
    Role,
)
from api.utils import service_accounts
from api.utils.agents import mint_agent_token
from api.utils.crypto import (
    blake2b_digest,
    decrypt_asymmetric,
    decrypt_raw,
    ed25519_pk_to_kx,
    ed25519_to_kx,
    encrypt_asymmetric,
    env_keypair,
    random_hex,
    split_secret_hex,
    wrap_share_hex,
    xor_bytes,
)


def new_keyring():
    """libsodium ``crypto_sign_keypair()`` in hex, with the JSON a copy holds."""

    public_key, private_key = (key.hex() for key in crypto_sign_keypair())
    kx_public_key, kx_private_key = ed25519_to_kx(public_key, private_key)
    return SimpleNamespace(
        public_key=public_key,
        private_key=private_key,
        kx_public_key=kx_public_key,
        kx_private_key=kx_private_key,
        json=json.dumps(
            {"publicKey": public_key, "privateKey": private_key},
            separators=(",", ":"),
        ),
    )


def give_identity(member):
    """Give a member account keys, as finishing account setup does."""

    keyring = new_keyring()
    member.identity_key = keyring.public_key
    member.save(update_fields=["identity_key"])
    member.test_keyring = keyring
    return keyring


def _ensure_identity(member):
    try:
        ed25519_pk_to_kx(member.identity_key)
    except Exception:
        give_identity(member)


def wrap_for_member(keyring, member):
    return encrypt_asymmetric(keyring.json, ed25519_pk_to_kx(member.identity_key))


def new_agent_holders(creator):
    """Who a new Agent's key is copied to, as the Console's browser does: the
    creator and every member with account keys whose role reaches every Agent."""

    return [
        creator,
        *OrganisationMember.objects.filter(
            organisation_id=creator.organisation_id,
            deleted_at__isnull=True,
            role__is_default=True,
            role__managed_key__in=("owner", "admin"),
        )
        .exclude(id=creator.id)
        .exclude(identity_key__isnull=True)
        .exclude(identity_key="")
        .order_by("id"),
    ]


def copy_for(member, keyring=None):
    """A copy of an Agent's keyring for a member, as a holder's browser sends it."""

    keyring = keyring or new_keyring()
    try:
        return wrap_for_member(keyring, member)
    except Exception:
        # A placeholder identity key: sealed to a key nobody holds.
        return encrypt_asymmetric(keyring.json, new_keyring().kx_public_key)


def seal_for_server(text):
    public_key, _ = service_accounts.get_server_keypair()
    return encrypt_asymmetric(text, public_key.hex())


def wrap_for_server(keyring):
    return seal_for_server(keyring.json)


def open_copy(wrapped_keyring, member_keyring):
    """A member's copy of an Agent keyring, opened with the member's own keys."""

    return json.loads(
        decrypt_asymmetric(
            wrapped_keyring, member_keyring.kx_private_key, member_keyring.kx_public_key
        )
    )


def handler_variable(member, keyring, agent=None):
    """A member's copy as a GraphQL variable."""

    value = {
        "memberId": str(member.id),
        "wrappedKeyring": wrap_for_member(keyring, member),
    }
    if agent is not None:
        value["agentId"] = str(agent.id)
    return value


def new_agent_keys(member, *, server=True, keyring=None):
    """The key arguments of ``CreateAgentMutation.mutate`` for a keyring made
    here: the member's own copy and, with ``server``, the server's, which lets
    the server mint tokens."""

    _ensure_identity(member)
    keyring = keyring or new_keyring()
    return {
        "identity_key": keyring.public_key,
        "handlers": [
            SimpleNamespace(
                agent_id=None,
                member_id=str(holder.id),
                wrapped_keyring=copy_for(holder, keyring),
            )
            for holder in new_agent_holders(member)
        ],
        "server_wrapped_keyring": wrap_for_server(keyring) if server else None,
    }


def server_held_keys():
    """The key arguments of ``create_agent_with_default_workflow`` for a
    keyring made here that the server also holds, so it can mint tokens."""

    keyring = new_keyring()
    return {
        "identity_key": keyring.public_key,
        "server_wrapped_keyring": wrap_for_server(keyring),
    }


def new_agent_variables(member, *, keyring=None):
    """``new_agent_keys`` as the variables of a ``createAgent`` document."""

    _ensure_identity(member)
    keyring = keyring or new_keyring()
    return {
        "identityKey": keyring.public_key,
        "handlers": [
            {"memberId": str(holder.id), "wrappedKeyring": copy_for(holder, keyring)}
            for holder in new_agent_holders(member)
        ],
    }


def token_material(keyring, workflow_id):
    """A token and what ``createAgentToken`` is sent for it."""

    token, wrap_key = random_hex(32), random_hex(32)
    share_a, share_b = split_secret_hex(keyring.kx_private_key)
    wrapped_key_share = wrap_share_hex(share_b, wrap_key)
    token_digest = hashlib.blake2b(token.encode("utf-8"), digest_size=32).hexdigest()
    identity_key = keyring.kx_public_key
    return SimpleNamespace(
        token=token,
        token_digest=token_digest,
        identity_key=identity_key,
        wrapped_key_share=wrapped_key_share,
        full_token=f"pss_agent:v1:{token}:{identity_key}:{share_a}:{wrap_key}",
        bearer=f"Bearer Agent {token}",
    )


def agent_key_from_token(full_token, wrapped_key_share):
    """The Agent's key exchange keypair as the CLI rebuilds it: the token's
    share and the server's, which the token's wrap key opens."""

    _, _, _, kx_public_key, share_a, wrap_key = full_token.split(":")
    share_b = decrypt_raw(
        bytes.fromhex(wrapped_key_share), bytes.fromhex(wrap_key)
    ).decode()
    kx_private_key = xor_bytes(bytes.fromhex(share_a), bytes.fromhex(share_b)).hex()
    return kx_public_key, kx_private_key


def e2e_app(space, name="ledger", environments=("Development", "Staging")):
    """An app without server-side encryption whose environments have real keys.

    Each environment carries its ``seed``, ``salt`` and ``private_key`` for the test.
    """

    app = App.objects.create(
        organisation=space.organisation,
        name=name,
        identity_key="00" * 32,
        app_token="00" * 32,
        app_seed="00",
        wrapped_key_share="00",
        sse_enabled=False,
    )
    created = []
    for index, env_name in enumerate(environments):
        seed, salt = random_hex(32), random_hex(32)
        public_key, private_key = env_keypair(seed)
        environment = Environment.objects.create(
            app=app,
            name=env_name,
            env_type="custom",
            index=index,
            identity_key=public_key,
            wrapped_seed="00",
            wrapped_salt="00",
        )
        environment.seed, environment.salt = seed, salt
        environment.private_key = private_key
        created.append(environment)
    return app, created


def give_environment_key(member, environment):
    """A member's own copy of an environment's key, sealed to their keys."""

    public_key = ed25519_pk_to_kx(member.identity_key)
    return EnvironmentKey.objects.create(
        environment=environment,
        user=member,
        identity_key=environment.identity_key,
        wrapped_seed=encrypt_asymmetric(environment.seed, public_key),
        wrapped_salt=encrypt_asymmetric(environment.salt, public_key),
    )


def environment_key(environment, agent, **changes):
    """The copy of an environment's key a browser makes for an Agent, as the
    ``AgentEnvironmentKeyInput`` a mutation receives."""

    public_key = ed25519_pk_to_kx(agent.identity_key)
    return {
        "environment_id": str(environment.id),
        "identity_key": environment.identity_key,
        "wrapped_seed": encrypt_asymmetric(environment.seed, public_key),
        "wrapped_salt": encrypt_asymmetric(environment.salt, public_key),
        **changes,
    }


def environment_key_variable(environment, agent, *, name_agent=False):
    """The same copy as a GraphQL variable or as a member of ``inputs``."""

    key = environment_key(environment, agent)
    value = {
        "environmentId": key["environment_id"],
        "identityKey": key["identity_key"],
        "wrappedSeed": key["wrapped_seed"],
        "wrappedSalt": key["wrapped_salt"],
    }
    if name_agent:
        value["agentId"] = str(agent.id)
    return value


def sealed_secret(environment, key, value, comment=""):
    """One secret as the CLI seals it for the end-to-end secrets API."""

    public_key = environment.identity_key
    return {
        "key": encrypt_asymmetric(key.upper(), public_key),
        "keyDigest": blake2b_digest(key.upper(), environment.salt),
        "value": encrypt_asymmetric(value, public_key),
        "comment": encrypt_asymmetric(comment, public_key) if comment else "",
        "path": "/",
    }


ACTIONS = ["create", "read", "update", "delete"]
AGENT_ROLE = {
    "permissions": {
        "Agents": ACTIONS,
        "AgentConnections": ACTIONS,
        "AgentRequests": ACTIONS,
    },
    "app_permissions": {"Secrets": ACTIONS},
    "agent_permissions": {
        "AgentWorkflows": ACTIONS,
        "AgentRuntime": ["create"],
        "AgentTokens": ACTIONS,
        "AgentMemberships": ACTIONS,
    },
}


def add_member(organisation, label, *, managed_key=None, permissions=None, identity=True):
    """A member with account keys: a managed role such as ``owner`` or
    ``admin``, which reaches every Agent, or a custom one that reaches only
    the Agents the member is assigned to."""

    if managed_key:
        role, _ = Role.objects.get_or_create(
            organisation=organisation,
            managed_key=managed_key,
            defaults={"name": managed_key.title(), "is_default": True},
        )
    else:
        role = Role.objects.create(
            organisation=organisation,
            name=f"Agent keys {label} {uuid4().hex[:6]}",
            permissions=AGENT_ROLE if permissions is None else permissions,
        )
    user = CustomUser.objects.create_user(
        username=f"agent-keys-{label}-{uuid4().hex[:8]}",
        email=f"agent-keys-{label}-{uuid4().hex[:8]}@example.com",
    )
    member = OrganisationMember.objects.create(
        organisation=organisation, user=user, role=role
    )
    if identity:
        give_identity(member)
    return member


def execute(member, document, **variables):
    """Run a GraphQL document as a signed-in member."""

    from backend.schema import schema

    request = RequestFactory().post("/graphql/")
    request.user = member.user
    return schema.execute(document, variables=variables, context_value=request)


CREATE_AGENT = """
mutation(
  $org: ID!, $name: String!, $identityKey: String!,
  $handlers: [AgentHandlerInput!]!, $serverWrappedKeyring: String
) {
  createAgent(
    organisationId: $org, name: $name, harnessType: "other",
    identityKey: $identityKey, handlers: $handlers,
    serverWrappedKeyring: $serverWrappedKeyring
  ) {
    agent { id identityKey serverSideKeyManagementEnabled wrappedKeyring }
    defaultWorkflow { id }
  }
}
"""


def create_agent(creator, *holders, name="Ledger Agent", server=False):
    """Create an Agent through ``createAgent`` with a keyring made here, copied
    to the creator, every member who reaches every Agent and ``holders``.
    Returns the Agent, its first Workflow and the keyring."""

    keyring = new_keyring()
    members = {str(member.id): member for member in new_agent_holders(creator)}
    members.update((str(member.id), member) for member in holders)
    result = execute(
        creator,
        CREATE_AGENT,
        org=str(creator.organisation_id),
        name=name,
        identityKey=keyring.public_key,
        handlers=[
            {"memberId": member_id, "wrappedKeyring": copy_for(member, keyring)}
            for member_id, member in members.items()
        ],
        serverWrappedKeyring=wrap_for_server(keyring) if server else None,
    )
    assert result.errors is None, result.errors
    created = result.data["createAgent"]
    agent = Agent.objects.get(id=created["agent"]["id"])
    workflow = AgentWorkflow.objects.get(id=created["defaultWorkflow"]["id"])
    return agent, workflow, keyring


def token_client(keyring, workflow, member):
    """An API client that sends a token a member made in their browser for
    this Workflow, as the CLI does. It keeps the full token for the test."""

    material = token_material(keyring, workflow.id)
    token, _, _ = mint_agent_token(
        agent=workflow.agent,
        workflow=workflow,
        name=f"token-{uuid4().hex[:8]}",
        created_by=member,
        material={
            "token_digest": material.token_digest,
            "identity_key": material.identity_key,
            "wrapped_key_share": material.wrapped_key_share,
        },
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=material.bearer)
    client.full_token = material.full_token
    client.agent_token = token
    return client
