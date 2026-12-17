/**
 * @jest-environment node
 */

import _sodium from 'libsodium-wrappers-sumo'
import * as environments from '@/utils/crypto/environments'
import {
  OrganisationKeyring,
  decryptAsymmetric,
  decryptRaw,
  digest,
  envKeyring,
  getUserKxPrivateKey,
  getUserKxPublicKey,
  newEnvSalt,
  newEnvSeed,
} from '@/utils/crypto'
import {
  AgentKeyring,
  agentTokenRoute,
  generateAgentToken,
  newAgentKeyring,
  unwrapAgentKeyring,
  wrapAgentKeyring,
  wrapAgentKeyringForServer,
  wrapEnvSecretsForAgent,
} from '@/utils/crypto/agents'

import fixture from './fixtures/agentKeys.json'

const HEX_32 = /^[0-9a-f]{64}$/
const SEALED = /^ph:v1:[0-9a-f]{64}:[A-Za-z0-9+/]+=*$/

const newMember = async (): Promise<OrganisationKeyring> => {
  await _sodium.ready
  const signing = _sodium.crypto_sign_keypair()
  return {
    publicKey: _sodium.to_hex(signing.publicKey),
    privateKey: _sodium.to_hex(signing.privateKey),
    symmetricKey: '00'.repeat(32),
  }
}

const kxKeys = async (keyring: { publicKey: string; privateKey: string }) => ({
  publicKey: await getUserKxPublicKey(keyring.publicKey),
  privateKey: await getUserKxPrivateKey(keyring.privateKey),
})

const verifies = (signature: string, text: string, publicKey: string) =>
  _sodium.crypto_sign_verify_detached(
    _sodium.from_hex(signature),
    _sodium.from_string(text),
    _sodium.from_hex(publicKey)
  )

const xorHex = (a: string, b: string) =>
  _sodium.to_hex(_sodium.from_hex(a).map((byte, index) => byte ^ _sodium.from_hex(b)[index]))

beforeAll(async () => {
  await _sodium.ready
})

afterEach(() => jest.restoreAllMocks())

describe('newAgentKeyring', () => {
  test('is an Ed25519 signing key pair in hex', async () => {
    const keyring = await newAgentKeyring()

    expect(Object.keys(keyring).sort()).toEqual(['privateKey', 'publicKey'])
    expect(keyring.publicKey).toMatch(HEX_32)
    expect(keyring.privateKey).toMatch(/^[0-9a-f]{128}$/)
    // The private key carries the public key it signs for
    expect(
      _sodium.to_hex(_sodium.crypto_sign_ed25519_sk_to_pk(_sodium.from_hex(keyring.privateKey)))
    ).toBe(keyring.publicKey)
    const signature = _sodium.to_hex(
      _sodium.crypto_sign_detached(
        _sodium.from_string('hello'),
        _sodium.from_hex(keyring.privateKey)
      )
    )
    expect(verifies(signature, 'hello', keyring.publicKey)).toBe(true)
  })

  test('is new each time', async () => {
    const first = await newAgentKeyring()
    const second = await newAgentKeyring()
    expect(second.publicKey).not.toBe(first.publicKey)
    expect(second.privateKey).not.toBe(first.privateKey)
  })
})

describe("a member's copy of an Agent's keyring", () => {
  let member: OrganisationKeyring
  let agent: AgentKeyring

  beforeAll(async () => {
    member = await newMember()
    agent = await newAgentKeyring()
  })

  test('is sealed to the member and opens to the same keyring', async () => {
    const wrapped = await wrapAgentKeyring(agent, member.publicKey)

    expect(wrapped).toMatch(SEALED)
    expect(wrapped).not.toContain(agent.privateKey)
    expect(await unwrapAgentKeyring(wrapped, member)).toEqual(agent)
  })

  test('holds the keyring as JSON with its public and private key', async () => {
    const wrapped = await wrapAgentKeyring(agent, member.publicKey)
    const { publicKey, privateKey } = await kxKeys(member)

    expect(await decryptAsymmetric(wrapped, privateKey, publicKey)).toBe(
      `{"publicKey":"${agent.publicKey}","privateKey":"${agent.privateKey}"}`
    )
  })

  test('does not open for another member', async () => {
    const wrapped = await wrapAgentKeyring(agent, member.publicKey)
    await expect(unwrapAgentKeyring(wrapped, await newMember())).rejects.toBeDefined()
  })

  test('is a different ciphertext each time', async () => {
    expect(await wrapAgentKeyring(agent, member.publicKey)).not.toBe(
      await wrapAgentKeyring(agent, member.publicKey)
    )
  })

  test('can be wrapped again for another member by one who holds it', async () => {
    const other = await newMember()
    const mine = await wrapAgentKeyring(agent, member.publicKey)

    const theirs = await wrapAgentKeyring(await unwrapAgentKeyring(mine, member), other.publicKey)

    expect(await unwrapAgentKeyring(theirs, other)).toEqual(agent)
    await expect(unwrapAgentKeyring(theirs, member)).rejects.toBeDefined()
  })
})

describe("the server's copy of an Agent's keyring", () => {
  test("is sealed to the server's key as it is given, and opens to the keyring JSON", async () => {
    const agent = await newAgentKeyring()
    const server = _sodium.crypto_kx_keypair('hex')

    const wrapped = await wrapAgentKeyringForServer(agent, server.publicKey)

    expect(wrapped).toMatch(SEALED)
    expect(
      JSON.parse(await decryptAsymmetric(wrapped, server.privateKey, server.publicKey))
    ).toEqual(agent)
  })
})

describe('generateAgentToken', () => {
  const WORKFLOW_ID = '0b9f6f0e-3c0a-4d43-9d0e-6a5b7c1d2e3f'
  let agent: AgentKeyring

  beforeAll(async () => {
    agent = await newAgentKeyring()
  })

  test("the token is pss_agent:v1 with the Agent's key exchange public key", async () => {
    const { pssAgent, mutationPayload } = await generateAgentToken(agent, WORKFLOW_ID)

    const parts = pssAgent.split(':')
    expect(parts).toHaveLength(6)
    const [prefix, version, token, identityKey, shareA, wrapKey] = parts
    expect([prefix, version]).toEqual(['pss_agent', 'v1'])
    expect(token).toMatch(HEX_32)
    expect(shareA).toMatch(HEX_32)
    expect(wrapKey).toMatch(HEX_32)
    expect(identityKey).toBe(await getUserKxPublicKey(agent.publicKey))
    expect(mutationPayload.identityKey).toBe(identityKey)
  })

  test('the server is sent the BLAKE2b-256 digest of the token text, never the token', async () => {
    // hashlib.blake2b(("ab" * 32).encode(), digest_size=32).hexdigest()
    jest.spyOn(environments, 'newEnvToken').mockResolvedValue('ab'.repeat(32))

    const { pssAgent, mutationPayload } = await generateAgentToken(agent, WORKFLOW_ID)

    expect(pssAgent.split(':')[2]).toBe('ab'.repeat(32))
    expect(mutationPayload.tokenDigest).toBe(
      'c70eb7464bc4bf22e2a396674635d0501d70c930d05e856885f08b34a4f761fc'
    )
    expect(Object.keys(mutationPayload).sort()).toEqual([
      'identityKey',
      'signature',
      'tokenDigest',
      'wrappedKeyShare',
    ])
  })

  test('nothing sent to the server holds the token, its wrap key or its key share', async () => {
    const { pssAgent, mutationPayload } = await generateAgentToken(agent, WORKFLOW_ID)
    const [, , token, , shareA, wrapKey] = pssAgent.split(':')

    const sent = JSON.stringify(mutationPayload)
    for (const secret of [token, shareA, wrapKey, agent.privateKey])
      expect(sent).not.toContain(secret)
    expect(mutationPayload.tokenDigest).toMatch(HEX_32)
    expect(mutationPayload.tokenDigest).toBe(
      _sodium.to_hex(_sodium.crypto_generichash(32, _sodium.from_string(token), null))
    )
  })

  test("the Agent's key signs the Workflow, digest, identity key and wrapped share", async () => {
    const { mutationPayload } = await generateAgentToken(agent, WORKFLOW_ID)
    const { tokenDigest, identityKey, wrappedKeyShare, signature } = mutationPayload

    expect(signature).toMatch(/^[0-9a-f]{128}$/)
    expect(
      verifies(
        signature,
        `${WORKFLOW_ID}:${tokenDigest}:${identityKey}:${wrappedKeyShare}`,
        agent.publicKey
      )
    ).toBe(true)
  })

  test('the signature holds for nothing else', async () => {
    const { mutationPayload } = await generateAgentToken(agent, WORKFLOW_ID)
    const { tokenDigest, identityKey, wrappedKeyShare, signature } = mutationPayload
    const other = await newAgentKeyring()
    const text = (
      workflowId: string,
      digest = tokenDigest,
      key = identityKey,
      share = wrappedKeyShare
    ) => `${workflowId}:${digest}:${key}:${share}`

    expect(verifies(signature, text('another-workflow'), agent.publicKey)).toBe(false)
    expect(verifies(signature, text(WORKFLOW_ID, 'ff'.repeat(32)), agent.publicKey)).toBe(false)
    expect(
      verifies(signature, text(WORKFLOW_ID, tokenDigest, 'ff'.repeat(32)), agent.publicKey)
    ).toBe(false)
    expect(
      verifies(
        signature,
        text(WORKFLOW_ID, tokenDigest, identityKey, `${wrappedKeyShare}00`),
        agent.publicKey
      )
    ).toBe(false)
    expect(verifies(signature, text(WORKFLOW_ID), other.publicKey)).toBe(false)
  })

  test("the token's share and the wrapped share rebuild the Agent's key exchange private key", async () => {
    const { pssAgent, mutationPayload } = await generateAgentToken(agent, WORKFLOW_ID)
    const [, , , , shareA, wrapKey] = pssAgent.split(':')

    expect(mutationPayload.wrappedKeyShare).toMatch(/^[0-9a-f]+$/)
    expect(mutationPayload.wrappedKeyShare.length).toBeLessThanOrEqual(406)
    const shareB = _sodium.to_string(
      await decryptRaw(_sodium.from_hex(mutationPayload.wrappedKeyShare), _sodium.from_hex(wrapKey))
    )
    expect(shareB).toMatch(HEX_32)
    expect(xorHex(shareA, shareB)).toBe(await getUserKxPrivateKey(agent.privateKey))
  })

  test('each token has its own value, wrap key and shares', async () => {
    const first = await generateAgentToken(agent, WORKFLOW_ID)
    const second = await generateAgentToken(agent, WORKFLOW_ID)
    const [, , tokenA, , shareA, wrapA] = first.pssAgent.split(':')
    const [, , tokenB, , shareB, wrapB] = second.pssAgent.split(':')

    expect(tokenB).not.toBe(tokenA)
    expect(shareB).not.toBe(shareA)
    expect(wrapB).not.toBe(wrapA)
    expect(second.mutationPayload.tokenDigest).not.toBe(first.mutationPayload.tokenDigest)
    expect(second.mutationPayload.identityKey).toBe(first.mutationPayload.identityKey)
  })
})

describe("an Agent's copy of an environment's key", () => {
  test('opens to the seed and salt with the key an Agent token carries', async () => {
    const agent = await newAgentKeyring()
    const seed = await newEnvSeed()
    const salt = await newEnvSalt()

    const { wrappedSeed, wrappedSalt } = await wrapEnvSecretsForAgent(
      { seed, salt },
      agent.publicKey
    )

    expect(wrappedSeed).toMatch(SEALED)
    expect(wrappedSalt).toMatch(SEALED)
    const { publicKey, privateKey } = await kxKeys(agent)
    expect(await decryptAsymmetric(wrappedSeed, privateKey, publicKey)).toBe(seed)
    expect(await decryptAsymmetric(wrappedSalt, privateKey, publicKey)).toBe(salt)
  })

  test('opens with the key rebuilt from a token made for that Agent', async () => {
    const agent = await newAgentKeyring()
    const seed = await newEnvSeed()
    const { wrappedSeed } = await wrapEnvSecretsForAgent({ seed, salt: 'aa' }, agent.publicKey)
    const { pssAgent, mutationPayload } = await generateAgentToken(agent, 'workflow-1')
    const [, , , identityKey, shareA, wrapKey] = pssAgent.split(':')

    const shareB = _sodium.to_string(
      await decryptRaw(_sodium.from_hex(mutationPayload.wrappedKeyShare), _sodium.from_hex(wrapKey))
    )

    expect(await decryptAsymmetric(wrappedSeed, xorHex(shareA, shareB), identityKey)).toBe(seed)
  })

  test('does not open for another Agent', async () => {
    const agent = await newAgentKeyring()
    const { wrappedSeed } = await wrapEnvSecretsForAgent(
      { seed: await newEnvSeed(), salt: await newEnvSalt() },
      agent.publicKey
    )

    const other = await kxKeys(await newAgentKeyring())
    await expect(
      decryptAsymmetric(wrappedSeed, other.privateKey, other.publicKey)
    ).rejects.toBeDefined()
  })
})

describe('agentTokenRoute', () => {
  const held = { wrappedKeyring: 'ph:v1:aa:bb', serverSideKeyManagementEnabled: false }
  const serverOnly = { wrappedKeyring: null, serverSideKeyManagementEnabled: true }
  const both = { wrappedKeyring: 'ph:v1:aa:bb', serverSideKeyManagementEnabled: true }
  const neither = { wrappedKeyring: null, serverSideKeyManagementEnabled: false }

  test('a member who holds the key makes the token in the browser, once their keyring is open', () => {
    expect(agentTokenRoute(held, true)).toBe('client')
    expect(agentTokenRoute(held, false)).toBeNull()
  })

  test('the server makes it only when it holds the key', () => {
    expect(agentTokenRoute(serverOnly, true)).toBe('server')
    expect(agentTokenRoute(serverOnly, false)).toBe('server')
    expect(agentTokenRoute({}, true)).toBeNull()
  })

  test('the browser comes first when both hold it, and the server stands in for a locked keyring', () => {
    expect(agentTokenRoute(both, true)).toBe('client')
    expect(agentTokenRoute(both, false)).toBe('server')
  })

  test('there is no route when neither the member nor the server holds the key', () => {
    expect(agentTokenRoute(neither, true)).toBeNull()
    expect(agentTokenRoute(neither, false)).toBeNull()
  })
})

// The backend and the CLI open this same file in their own tests.
describe('the fixture the backend and the CLI open', () => {
  const agent = fixture.agentKeyring
  const { tokenDigest, identityKey, wrappedKeyShare, signature } = fixture.tokenMaterial
  const [prefix, version, token, tokenIdentityKey, shareA, wrapKey] = fixture.token.split(':')

  // As the CLI rebuilds it, from the token and the share the server keeps
  const agentKxPrivateKey = async () =>
    xorHex(
      shareA,
      _sodium.to_string(
        await decryptRaw(_sodium.from_hex(wrappedKeyShare), _sodium.from_hex(wrapKey))
      )
    )

  test("the member's and the server's copies open to the Agent's keyring", async () => {
    const member = { ...fixture.member, symmetricKey: '00'.repeat(32) }
    expect(await unwrapAgentKeyring(fixture.memberCopy, member)).toEqual(agent)
    expect(
      JSON.parse(
        await decryptAsymmetric(
          fixture.serverCopy,
          fixture.server.privateKey,
          fixture.server.publicKey
        )
      )
    ).toEqual(agent)
  })

  test("the token material is the token's digest and the Agent's signature for the Workflow", async () => {
    expect([prefix, version]).toEqual(['pss_agent', 'v1'])
    expect(identityKey).toBe(await getUserKxPublicKey(agent.publicKey))
    expect(tokenIdentityKey).toBe(identityKey)
    expect(tokenDigest).toBe(
      _sodium.to_hex(_sodium.crypto_generichash(32, _sodium.from_string(token), null))
    )
    expect(
      verifies(
        signature,
        `${fixture.workflowId}:${tokenDigest}:${identityKey}:${wrappedKeyShare}`,
        agent.publicKey
      )
    ).toBe(true)
  })

  test("the token and the wrapped share rebuild the Agent's key exchange private key", async () => {
    expect(await agentKxPrivateKey()).toBe(await getUserKxPrivateKey(agent.privateKey))
  })

  test("that key opens the Agent's copy of the environment's seed and salt", async () => {
    const { environment } = fixture
    const privateKey = await agentKxPrivateKey()

    expect(await decryptAsymmetric(environment.wrappedSeed, privateKey, identityKey)).toBe(
      environment.seed
    )
    expect(await decryptAsymmetric(environment.wrappedSalt, privateKey, identityKey)).toBe(
      environment.salt
    )
    // The key sent beside the copy is the environment's own
    expect((await envKeyring(environment.seed)).publicKey).toBe(environment.identityKey)
    expect(environment.publicKey).toBe(environment.identityKey)
  })

  test("the seed and salt open the environment's secret and give its key digest", async () => {
    const { environment, secret } = fixture
    const keys = await envKeyring(environment.seed)

    expect(await digest(secret.key, environment.salt)).toBe(secret.keyDigest)
    expect(await decryptAsymmetric(secret.encryptedKey, keys.privateKey, keys.publicKey)).toBe(
      secret.key
    )
    expect(await decryptAsymmetric(secret.encryptedValue, keys.privateKey, keys.publicKey)).toBe(
      secret.value
    )
  })
})
