/**
 * Helpers for the relayed CLI login: the approval page at `/webauth/v2#<request id>/<link key>`.
 *
 * The CLI opens a login request on the backend and prints a link. The CLI's one-time key is an
 * X-Wing public key (ML-KEM-768 with X25519): 1216 bytes, too long for a link. So the link
 * carries the request id and the key's BLAKE2b-256 hash, the link key. The backend hands the
 * page the key itself, and the page seals the new token to it only after checking that it
 * hashes to the link key. The link is the only thing the page trusts.
 */

import _sodium from 'libsodium-wrappers-sumo'
import { deviceSystemLine } from './tokens'

// ---------------------------------------------------------------------------
// The link
// ---------------------------------------------------------------------------

export const WEBAUTH_V2_PATH = '/webauth/v2'

export interface WebAuthLink {
  /** The request id: 16 random bytes as base64url without padding. Case-sensitive. */
  sessionId: string
  /** The BLAKE2b-256 hash of the CLI's one-time public key, lowercase hex. */
  linkKey: string
}

const REQUEST_ID = /^[A-Za-z0-9_-]{22}$/
const LINK_KEY = /^[0-9a-f]{64}$/
/** An X-Wing public key in lowercase hex: 1216 bytes. */
const SESSION_KEY = /^[0-9a-f]{2432}$/

/**
 * Read the two parts of a link: a request id, then a link key. Anything else is not a link, so
 * a link that was cut short is never sent to the backend.
 */
export const parseWebAuthLink = (
  parts: readonly string[] | null | undefined
): WebAuthLink | null => {
  if (!Array.isArray(parts) || parts.length !== 2) return null
  const [sessionId, linkKey] = parts
  if (typeof sessionId !== 'string' || typeof linkKey !== 'string') return null
  if (!REQUEST_ID.test(sessionId) || !LINK_KEY.test(linkKey)) return null
  return { sessionId, linkKey }
}

const HELD_LINK = 'phaseWebAuthLink'

const heldLink = (): string | null => {
  try {
    return window.sessionStorage.getItem(HELD_LINK)
  } catch {
    return null
  }
}

const holdLink = (fragment: string) => {
  try {
    window.sessionStorage.setItem(HELD_LINK, fragment)
  } catch {
    // Without storage the link is lost on the way through sign-in, and the user opens it again
  }
}

/**
 * The link this tab was opened with. The CLI prints it after a `#`, and a browser sends nothing
 * after a `#` to any server, so the link is in no access log.
 *
 * Signing in and setting up account keys come back to `/webauth/v2` with nothing after it. So
 * the tab keeps the link it was opened with, and puts it back in the address when it returns.
 * Something after the `#` that is not a link is never swapped for a link kept earlier.
 */
export const openedWebAuthLink = (): WebAuthLink | null => {
  const fragment = window.location.hash.replace(/^#/, '')
  if (fragment) {
    const link = parseWebAuthLink(fragment.split('/'))
    if (link) holdLink(fragment)
    return link
  }
  const held = heldLink()
  const link = held ? parseWebAuthLink(held.split('/')) : null
  if (link) window.history.replaceState(window.history.state, '', `#${held}`)
  return link
}

export const loginPathFor = (returnTo: string) =>
  `/login?callbackUrl=${encodeURIComponent(returnTo)}`

export const accountInitPathFor = (team: string, returnTo: string) =>
  `/${team}/account-init?callbackUrl=${encodeURIComponent(returnTo)}`

/**
 * The code the user compares with their terminal: BLAKE2b-256 of the 32 link key bytes, first 4
 * bytes, upper-case hex, shown as `XXXX-XXXX`. The CLI derives the same code from the same
 * link key.
 *
 * libsodium, not `crypto.subtle`: the latter is missing on a self-hosted Console served over
 * plain HTTP.
 */
export const verificationCode = async (linkKeyHex: string): Promise<string> => {
  if (!LINK_KEY.test(linkKeyHex)) throw new Error('Not a link key')
  await _sodium.ready
  const digest = _sodium.crypto_generichash(32, _sodium.from_hex(linkKeyHex), null)
  const code = _sodium.to_hex(digest.slice(0, 4)).toUpperCase()
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

// ---------------------------------------------------------------------------
// The request's key, and sealing to it
// ---------------------------------------------------------------------------

/**
 * True when `sessionKeyHex`, the key the backend handed over, is the key the link stands for:
 * an X-Wing public key whose BLAKE2b-256 hash is the link key. The page seals to no other key.
 */
export const isLinksSessionKey = async (
  sessionKeyHex: string | null | undefined,
  link: WebAuthLink
): Promise<boolean> => {
  if (typeof sessionKeyHex !== 'string' || !SESSION_KEY.test(sessionKeyHex)) return false
  await _sodium.ready
  const hash = _sodium.crypto_generichash(32, _sodium.from_hex(sessionKeyHex), null)
  return _sodium.to_hex(hash) === link.linkKey
}

/** Starts every value sealed to a login request's key. */
export const WEBAUTH_SEAL_PREFIX = 'ph:xw1:'

/** The two values the page seals for the CLI. */
export type WebAuthSealedField = 'pss' | 'email'

/**
 * What one sealed value is for: one field of the answer to one login request, on one Console.
 * The CLI opens a value with the same lines, so a value sealed for anything else does not open.
 *
 * `host` is the hostname of the Console the approval page is on, lower case, no port. The CLI
 * uses the hostname it opened the request on. So when some other host passed the CLI's request
 * on to this Console, what is approved here does not open for that CLI, and the other host
 * never gets the token.
 */
export const webAuthSealContext = (host: string, sessionId: string, field: WebAuthSealedField) =>
  `phase-webauth-seal-v1\n${host}\n${sessionId}\n${field}`

/** This Console's hostname as the seal names it. */
export const webAuthSealHost = () => window.location.hostname.toLowerCase()

/**
 * Seal one value of a login's answer so that only the CLI that opened the request can read it.
 *
 * X-Wing gives a fresh shared secret and the ciphertext that lets the CLI arrive at the same
 * one. The value is then encrypted with XChaCha20-Poly1305 under BLAKE2b-256 of the context,
 * keyed with that secret. The result is `ph:xw1:` and the base64 of
 * `X-Wing ciphertext (1120 bytes) || nonce (24 bytes) || box`.
 *
 * The key is checked against the link first, here, so nothing can be sealed to a key the link
 * does not stand for.
 */
export const sealForLogin = async (
  value: string,
  sessionKeyHex: string,
  link: WebAuthLink,
  field: WebAuthSealedField
): Promise<string> => {
  if (!(await isLinksSessionKey(sessionKeyHex, link)))
    throw new Error("This login request's key is not the one in the link")
  await _sodium.ready
  const sodium = _sodium

  const { ciphertext, sharedSecret } = sodium.crypto_kem_enc(sodium.from_hex(sessionKeyHex))
  const key = sodium.crypto_generichash(
    32,
    webAuthSealContext(webAuthSealHost(), link.sessionId, field),
    sharedSecret
  )
  try {
    const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES)
    const box = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(value, null, null, nonce, key)
    const sealed = new Uint8Array(ciphertext.length + nonce.length + box.length)
    sealed.set(ciphertext, 0)
    sealed.set(nonce, ciphertext.length)
    sealed.set(box, ciphertext.length + nonce.length)
    return WEBAUTH_SEAL_PREFIX + sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL)
  } finally {
    sodium.memzero(sharedSecret)
    sodium.memzero(key)
  }
}

// ---------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------

export type WebAuthRequestState = 'pending' | 'expired' | 'denied' | 'complete'

/** Where a request stands. One the backend does not know is expired. */
export const webAuthRequestState = (
  session: { status?: string | null } | null | undefined
): WebAuthRequestState => {
  if (!session) return 'expired'
  if (session.status === 'pending' || session.status === 'denied' || session.status === 'complete')
    return session.status
  return 'expired'
}

export type WebAuthStep = 'token' | 'submit' | 'deny'

/**
 * The reason the backend gives for refusing a step, in the error's `extensions.code`. A refusal
 * without one is worked out from where the request stands afterwards.
 */
export const WEBAUTH_ERROR_CODES = {
  /** The link key is not the hash of the request's key. */
  linkInvalid: 'WEBAUTH_LINK_INVALID',
  expired: 'WEBAUTH_EXPIRED',
  denied: 'WEBAUTH_DENIED',
  alreadyApproved: 'WEBAUTH_ALREADY_APPROVED',
} as const

type GraphQLErrorLike = { message?: string; extensions?: { code?: unknown } | null }
type ApolloErrorLike = {
  graphQLErrors?: readonly GraphQLErrorLike[] | null
  networkError?: { statusCode?: number; message?: string } | null
  message?: string
}

const asApolloError = (error: unknown): ApolloErrorLike =>
  error && typeof error === 'object' ? (error as ApolloErrorLike) : {}

/** The backend answered and said no, as opposed to not being reached. */
export const isRefusedByBackend = (error: unknown): boolean =>
  (asApolloError(error).graphQLErrors?.length ?? 0) > 0

/** The request never got an answer: the network failed, or the server did before any resolver. */
export const isNotReachedError = (error: unknown): boolean =>
  !isRefusedByBackend(error) && !!asApolloError(error).networkError

/** The login request error code on a refusal, or null when it carries none. */
export const webAuthErrorCode = (error: unknown): string | null => {
  for (const item of asApolloError(error).graphQLErrors ?? []) {
    const code = item?.extensions?.code
    if (typeof code === 'string' && code.startsWith('WEBAUTH_')) return code
  }
  return null
}

export type WebAuthRefusal = 'expired' | 'denied' | 'complete' | 'invalid' | 'retry'

/**
 * What to show after the backend refused a step.
 *
 * The backend's own reason comes first. Without one, the request is looked at again: one that
 * is gone, denied or used says so, and one that is still pending and refuses to be answered was
 * reached with the wrong key, so the link is not valid. Making the token can fail for other
 * reasons (permissions, a name), so that step is tried again.
 */
export const webAuthRefusal = (
  step: WebAuthStep,
  stateAfter: WebAuthRequestState,
  code: string | null = null
): WebAuthRefusal => {
  if (code === WEBAUTH_ERROR_CODES.linkInvalid) return 'invalid'
  if (code === WEBAUTH_ERROR_CODES.expired) return 'expired'
  if (code === WEBAUTH_ERROR_CODES.denied) return 'denied'
  if (code === WEBAUTH_ERROR_CODES.alreadyApproved) return 'complete'
  if (stateAfter !== 'pending') return stateAfter
  if (step === 'token' || code !== null) return 'retry'
  return 'invalid'
}

/** The Console session has ended: the GraphQL endpoint answers 401 or 403 before any resolver. */
export const isSignedOutError = (error: unknown): boolean => {
  const { networkError } = asApolloError(error)
  if (!networkError) return false
  if (networkError.statusCode === 401 || networkError.statusCode === 403) return true
  return networkError.statusCode === undefined && /\b(401|403)\b/.test(networkError.message ?? '')
}

/** The backend's own words for a refusal, or a fallback when there are none. */
export const refusalMessage = (error: unknown, fallback: string): string => {
  const first = asApolloError(error).graphQLErrors?.[0]?.message
  if (first) return first
  if (isRefusedByBackend(error)) return fallback
  return error instanceof Error && error.message ? error.message : fallback
}

// ---------------------------------------------------------------------------
// Organisations
// ---------------------------------------------------------------------------

type OrganisationLike = {
  id: string
  requireSso?: boolean | null
  memberScimManaged?: boolean | null
  deletedAt?: unknown
}

type SignedInUserLike = { authMethod?: string | null; authSsoOrgId?: string | null } | null

/**
 * Why the user cannot sign the CLI in to this organisation from the current session, or null
 * when they can. Mirrors the organisation cards on the home page.
 */
export const organisationSignInBlock = (
  organisation: OrganisationLike,
  user: SignedInUserLike | undefined
): 'deleted' | 'sso' | null => {
  if (organisation.deletedAt) return 'deleted'
  const ssoRequired = Boolean(organisation.requireSso || organisation.memberScimManaged)
  if (!ssoRequired) return null
  return user?.authMethod === 'sso' && user?.authSsoOrgId === organisation.id ? null : 'sso'
}

/**
 * The organisation the page opens on when none is active: the one the user last made a token
 * in (`savedId`, which the backend reads from their tokens), else the first they own, else the
 * first they can sign in to. Null when there is none they can sign in to.
 */
export const defaultWebAuthOrganisation = <
  T extends OrganisationLike & { role?: { name?: string | null } | null },
>(
  organisations: readonly T[],
  user: SignedInUserLike | undefined,
  savedId: string | null
): T | null => {
  const usable = organisations.filter((item) => organisationSignInBlock(item, user) === null)
  return (
    usable.find((item) => item.id === savedId) ??
    usable.find((item) => item.role?.name?.toLowerCase() === 'owner') ??
    usable[0] ??
    null
  )
}

// ---------------------------------------------------------------------------
// Sign in as
// ---------------------------------------------------------------------------

export type WebAuthTokenKind = 'personal' | 'service_account' | 'agent'

export const WEBAUTH_TOKEN_KINDS: readonly {
  value: WebAuthTokenKind
  title: string
  line: string
}[] = [
  { value: 'agent', title: 'Agent', line: 'For your AI coding harness' },
  {
    value: 'service_account',
    title: 'Service account',
    line: 'Scoped access to specific resources',
  },
  { value: 'personal', title: 'Personal access token', line: 'Carries your own permissions' },
]

/** The choice the page opens on: what the CLI asked for, else the personal access token. */
export const initialTokenKind = (requestedType: string | null | undefined): WebAuthTokenKind =>
  WEBAUTH_TOKEN_KINDS.find((kind) => kind.value === requestedType)?.value ?? 'personal'

/** A token of any kind can be pinned when the CLI offered a device key. */
export const canPinToken = (hasDevice: boolean): boolean => hasDevice

type ServiceAccountLike = {
  serverSideKeyManagementEnabled?: boolean | null
  handlers?: readonly ({ wrappedKeyring: string; user: { self?: boolean | null } } | null)[] | null
}

/** The current user's copy of the service account's keys, when they are one of its handlers. */
export const ownServiceAccountHandler = (account: ServiceAccountLike) =>
  account.handlers?.find((handler) => handler?.user.self === true) ?? null

/**
 * How a token for this service account gets made: in the browser by one of its handlers, on the
 * server when the account's keys are managed there, or not at all.
 */
export const serviceAccountTokenRoute = (
  account: ServiceAccountLike,
  keyringUnlocked: boolean
): 'client' | 'server' | null => {
  if (ownServiceAccountHandler(account) && keyringUnlocked) return 'client'
  if (account.serverSideKeyManagementEnabled === true) return 'server'
  return null
}

// ---------------------------------------------------------------------------
// Expiry
// ---------------------------------------------------------------------------

/** A lifetime in seconds. `0` is Never. */
export const WEBAUTH_NEVER = 0
export const WEBAUTH_MIN_LIFETIME = 60
export const WEBAUTH_MAX_LIFETIME = 315360000
export const WEBAUTH_DEFAULT_LIFETIME = 86400

const DAY = 86400
const HOUR = 3600
const MINUTE = 60

const PRESET_LIFETIMES: readonly number[] = [DAY, 7 * DAY, 30 * DAY, 60 * DAY, 90 * DAY]

/** A lifetime the CLI may ask for. It cannot ask for Never. */
export const isRequestableLifetime = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= WEBAUTH_MIN_LIFETIME &&
  value <= WEBAUTH_MAX_LIFETIME

/** A lifetime the page may send: Never, or one the CLI could have asked for. */
export const isWebAuthLifetime = (value: unknown): value is number =>
  value === WEBAUTH_NEVER || isRequestableLifetime(value)

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`

/** "24 hours", "7 days", "Never". A whole day reads as 24 hours, as on the list. */
export const describeLifetime = (lifetime: number): string => {
  if (lifetime === WEBAUTH_NEVER) return 'Never'
  if (lifetime === DAY) return '24 hours'
  if (lifetime % DAY === 0) return plural(lifetime / DAY, 'day')
  if (lifetime % HOUR === 0) return plural(lifetime / HOUR, 'hour')
  if (lifetime % MINUTE === 0) return plural(lifetime / MINUTE, 'minute')
  return plural(lifetime, 'second')
}

export interface WebAuthExpiryOption {
  lifetime: number
  label: string
}

/**
 * The choices in the Expires dropdown: 24 hours, 7 days, 30 days, 60 days, 90 days and Never,
 * plus any other lifetime the page has to be able to show (what the CLI asked for, or a saved
 * choice), each in its place by length.
 */
export const webAuthExpiryOptions = (
  ...others: readonly (number | null | undefined)[]
): WebAuthExpiryOption[] => {
  const finite = new Set(PRESET_LIFETIMES)
  others.forEach((lifetime) => {
    if (isRequestableLifetime(lifetime)) finite.add(lifetime)
  })
  return [...Array.from(finite).sort((a, b) => a - b), WEBAUTH_NEVER].map((lifetime) => ({
    lifetime,
    label: describeLifetime(lifetime),
  }))
}

export type WebAuthExpirySource = 'requested' | 'saved' | 'default' | 'chosen'

export interface WebAuthExpiry {
  lifetime: number
  /** Where the value came from. `chosen` once the user picks one themselves. */
  source: WebAuthExpirySource
  /** The value the page opened on. */
  openedOn: number
}

/** What the dropdown opens on: the CLI's ask, else the saved choice, else 24 hours. */
export const initialWebAuthExpiry = (
  requestedLifetime: number | null | undefined,
  savedLifetime: number | null | undefined
): WebAuthExpiry => {
  if (isRequestableLifetime(requestedLifetime))
    return { lifetime: requestedLifetime, source: 'requested', openedOn: requestedLifetime }
  if (isWebAuthLifetime(savedLifetime))
    return { lifetime: savedLifetime, source: 'saved', openedOn: savedLifetime }
  return {
    lifetime: WEBAUTH_DEFAULT_LIFETIME,
    source: 'default',
    openedOn: WEBAUTH_DEFAULT_LIFETIME,
  }
}

export const chooseWebAuthExpiry = (current: WebAuthExpiry, lifetime: number): WebAuthExpiry => ({
  lifetime,
  source: 'chosen',
  openedOn: current.openedOn,
})

/**
 * Whether to remember the expiry after a successful approval: only a value the user picked
 * themselves, never one that came from the CLI, the default, or the choice already saved.
 */
export const shouldSaveWebAuthExpiry = (expiry: WebAuthExpiry): boolean =>
  expiry.source === 'chosen' && expiry.lifetime !== expiry.openedOn

/** When the token stops working, in milliseconds since the epoch. Null for Never. */
export const webAuthExpiryTimestamp = (
  lifetime: number,
  now: number = Date.now()
): number | null => (lifetime === WEBAUTH_NEVER ? null : now + lifetime * 1000)

const ordinal = (day: number): string => {
  if (day % 100 >= 11 && day % 100 <= 13) return `${day}th`
  return `${day}${['th', 'st', 'nd', 'rd'][day % 10] ?? 'th'}`
}

/** "Dec 15th, 1:54 PM", in local time, with the year only when it is not this one. */
export const formatWebAuthExpiryDate = (timestamp: number, now: number = Date.now()): string => {
  const date = new Date(timestamp)
  const month = date.toLocaleString('en-US', { month: 'short' })
  const year = date.getFullYear() === new Date(now).getFullYear() ? '' : `, ${date.getFullYear()}`
  const time = date.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' })
  return `${month} ${ordinal(date.getDate())}${year}, ${time}`
}

/** The line under the dropdown, and the expiry in the summary after approving. */
export const describeWebAuthExpiry = (lifetime: number, now: number = Date.now()): string => {
  const timestamp = webAuthExpiryTimestamp(lifetime, now)
  return timestamp === null ? 'Never expires' : `Expires ${formatWebAuthExpiryDate(timestamp, now)}`
}

export const summariseWebAuthExpiry = describeWebAuthExpiry

// ---------------------------------------------------------------------------
// The sealed answer
// ---------------------------------------------------------------------------

export const WEBAUTH_PAYLOAD_MAX_BYTES = 8192

// What `sealForLogin` makes: `ph:xw1:` and standard base64.
const SEALED = /^ph:xw1:[A-Za-z0-9+/]+={0,2}$/

export interface WebAuthPayload {
  /** The whole token, sealed to the request's key. */
  pss: string
  /** The user's email, sealed. Personal access tokens only. */
  email?: string
  pinned: boolean
  /** The expiry chosen on the page, in seconds. `0` for Never. */
  lifetime: number
}

/**
 * The JSON string handed to `submitWebAuthToken`. It holds `pss`, `email` for a personal access
 * token, `pinned` and `lifetime`, and nothing else.
 */
export const buildWebAuthPayload = (payload: WebAuthPayload): string => {
  if (!SEALED.test(payload.pss)) throw new Error('The token is not sealed')
  if (payload.email !== undefined && !SEALED.test(payload.email))
    throw new Error('The email is not sealed')
  if (!isWebAuthLifetime(payload.lifetime)) throw new Error('The expiry is out of range')

  const wrapped = JSON.stringify({
    pss: payload.pss,
    ...(payload.email !== undefined ? { email: payload.email } : {}),
    pinned: payload.pinned === true,
    lifetime: payload.lifetime,
  })
  // Every character is ASCII, so the length is the size in bytes
  if (wrapped.length > WEBAUTH_PAYLOAD_MAX_BYTES) throw new Error('The sealed token is too large')
  return wrapped
}

// ---------------------------------------------------------------------------
// The device
// ---------------------------------------------------------------------------

type ClientLike = {
  cliVersion?: string | null
  os?: string | null
  osVersion?: string | null
  kind?: string | null
  model?: string | null
  chip?: string | null
  hostname?: string | null
  user?: string | null
  terminal?: string | null
  aiTool?: string | null
  ssh?: boolean | null
  container?: boolean | null
  ci?: boolean | null
}

type SessionLike = {
  ipAddress?: string | null
  client?: ClientLike | null
  device?: { name: string; keyKind: string; fingerprint: string } | null
}

const text = (value: string | null | undefined) => (value ?? '').trim()

/** The machine's name: the device's when the CLI has a device key, else its hostname. */
export const webAuthDeviceName = (session: SessionLike): string =>
  text(session.device?.name) || text(session.client?.hostname) || 'Unknown device'

/** "MacBook Pro · Apple M3 Max · macOS 27.2.1" */
export const webAuthDeviceLine = (session: SessionLike): string =>
  deviceSystemLine(session.client ?? {}).join(' · ')

export interface WebAuthDeviceFact {
  label: string
  value: string
}

/** The facts under the device's name. */
export const webAuthDeviceFacts = (session: SessionLike): WebAuthDeviceFact[] => {
  // Only the address: the CLI's version, terminal and user are not shown. Whether the request
  // came from this browser's network is not a fact here either: the page warns when it did not.
  return [{ label: 'IP address', value: text(session.ipAddress) }].filter(
    (fact) => fact.value !== ''
  )
}

/** Where the CLI says it is running, when that is somewhere other than a person's terminal. */
export const webAuthDeviceFlags = (session: SessionLike): string[] => {
  const client = session.client ?? {}
  const aiTool = text(client.aiTool)
  return [
    client.ssh === true ? 'SSH session' : '',
    client.container === true ? 'Container' : '',
    client.ci === true ? 'CI' : '',
    aiTool ? `AI coding tool: ${aiTool}` : '',
  ].filter(Boolean)
}
