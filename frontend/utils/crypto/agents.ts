import _sodium from 'libsodium-wrappers-sumo'
import { newEnvToken, newEnvWrapKey } from './environments'
import { decryptAsymmetric, encryptAsymmetric, getWrappedKeyShare } from './general'
import { splitSecret } from './keyshares'
import { OrganisationKeyring } from './types'
import { getUserKxPrivateKey, getUserKxPublicKey } from './users'

/** An Ed25519 signing key pair, hex encoded. */
export type AgentKeyring = { publicKey: string; privateKey: string }

export const newAgentKeyring = async (): Promise<AgentKeyring> => {
  await _sodium.ready
  const sodium = _sodium

  const keyPair = sodium.crypto_sign_keypair()
  return {
    publicKey: sodium.to_hex(keyPair.publicKey),
    privateKey: sodium.to_hex(keyPair.privateKey),
  }
}

export const wrapAgentKeyring = async (keyring: AgentKeyring, memberIdentityKey: string) =>
  encryptAsymmetric(JSON.stringify(keyring), await getUserKxPublicKey(memberIdentityKey))

export const wrapAgentKeyringForServer = (keyring: AgentKeyring, serverPublicKey: string) =>
  encryptAsymmetric(JSON.stringify(keyring), serverPublicKey)

export const UNUSABLE_AGENT_KEY =
  "Your copy of this Agent's key cannot be used. Ask an Owner or Admin to share it with you again."

/** Whether the private key is the one its seed half derives, public half included. */
const isKeyPairOf = (publicKey: unknown, privateKey: unknown) => {
  if (typeof publicKey !== 'string' || typeof privateKey !== 'string') return false
  try {
    const derived = _sodium.crypto_sign_seed_keypair(_sodium.from_hex(privateKey).slice(0, 32))
    return (
      _sodium.to_hex(derived.privateKey) === privateKey &&
      _sodium.to_hex(derived.publicKey) === publicKey
    )
  } catch {
    return false
  }
}

export const unwrapAgentKeyring = async (
  wrappedKeyring: string,
  userKeyring: OrganisationKeyring,
  agentIdentityKey: string | null | undefined
): Promise<AgentKeyring> => {
  await _sodium.ready
  const { publicKey, privateKey } = JSON.parse(
    await decryptAsymmetric(
      wrappedKeyring,
      await getUserKxPrivateKey(userKeyring.privateKey),
      await getUserKxPublicKey(userKeyring.publicKey)
    )
  )
  if (publicKey !== agentIdentityKey || !isKeyPairOf(publicKey, privateKey))
    throw new Error(UNUSABLE_AGENT_KEY)
  return { publicKey, privateKey }
}

/** `pssAgent` is the token; only `mutationPayload` is sent to the server. */
export const generateAgentToken = async (keyring: AgentKeyring) => {
  await _sodium.ready
  const sodium = _sodium

  const wrapKey = await newEnvWrapKey()
  const token = await newEnvToken()

  const identityKey = await getUserKxPublicKey(keyring.publicKey)
  const keyShares = await splitSecret(await getUserKxPrivateKey(keyring.privateKey))
  const wrappedKeyShare = await getWrappedKeyShare(keyShares[1], wrapKey)
  const tokenDigest = sodium.to_hex(sodium.crypto_generichash(32, sodium.from_string(token), null))

  return {
    pssAgent: `pss_agent:v1:${token}:${identityKey}:${keyShares[0]}:${wrapKey}`,
    mutationPayload: { tokenDigest, identityKey, wrappedKeyShare },
  }
}

export const wrapEnvSecretsForAgent = async (
  envSecrets: { seed: string; salt: string },
  agentIdentityKey: string
) => {
  const agentKxKey = await getUserKxPublicKey(agentIdentityKey)
  return {
    wrappedSeed: await encryptAsymmetric(envSecrets.seed, agentKxKey),
    wrappedSalt: await encryptAsymmetric(envSecrets.salt, agentKxKey),
  }
}

export type AgentKeyCustody = {
  identityKey?: string | null
  /** The member's own copy of the Agent's keyring. */
  wrappedKeyring?: string | null
  serverSideKeyManagementEnabled?: boolean | null
}

/** In the browser by a member who holds the Agent's key, on the server when it holds one, or not at all. */
export const agentTokenRoute = (
  agent: AgentKeyCustody,
  keyringUnlocked: boolean
): 'client' | 'server' | null => {
  if (agent.wrappedKeyring && keyringUnlocked) return 'client'
  if (agent.serverSideKeyManagementEnabled === true) return 'server'
  return null
}
