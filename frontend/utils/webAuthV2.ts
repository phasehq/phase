/**
 * Helpers for the relayed CLI login: the approval page at `/webauth/v2/<request id>/<key>`.
 *
 * The CLI opens a login request on the backend and prints a link. The request id and the CLI's
 * one-time public key are both in the link's path. That key is the only key the browser seals
 * the new token to, and it is never taken from the backend.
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
  /** The CLI's one-time X25519 public key, lowercase hex. */
  publicKey: string
}

const REQUEST_ID = /^[A-Za-z0-9_-]{22}$/
const SESSION_KEY = /^[0-9a-f]{64}$/

/**
 * Read the two path parts after `/webauth/v2`. Anything but a request id followed by a key is
 * not a link, so a link that was cut short is never sent to the backend.
 */
export const parseWebAuthLink = (
  parts: readonly string[] | null | undefined
): WebAuthLink | null => {
  if (!Array.isArray(parts) || parts.length !== 2) return null
  const [sessionId, publicKey] = parts
  if (typeof sessionId !== 'string' || typeof publicKey !== 'string') return null
  if (!REQUEST_ID.test(sessionId) || !SESSION_KEY.test(publicKey)) return null
  return { sessionId, publicKey }
}

/** The link's own path, to come back to after signing in or setting up account keys. */
export const webAuthLinkPath = (link: WebAuthLink) =>
  `${WEBAUTH_V2_PATH}/${link.sessionId}/${link.publicKey}`

export const loginPathFor = (returnTo: string) =>
  `/login?callbackUrl=${encodeURIComponent(returnTo)}`

export const accountInitPathFor = (team: string, returnTo: string) =>
  `/${team}/account-init?callbackUrl=${encodeURIComponent(returnTo)}`

/**
 * The code the user compares with their terminal: SHA-256 of the 32 raw key bytes, first 4
 * bytes, upper-case hex, shown as `XXXX-XXXX`. The CLI derives the same code from the same key.
 *
 * libsodium, not `crypto.subtle`: the latter is missing on a self-hosted Console served over
 * plain HTTP.
 */
export const verificationCode = async (publicKeyHex: string): Promise<string> => {
  if (!SESSION_KEY.test(publicKeyHex)) throw new Error('Not a session key')
  await _sodium.ready
  const digest = _sodium.crypto_hash_sha256(_sodium.from_hex(publicKeyHex))
  const code = _sodium.to_hex(digest.slice(0, 4)).toUpperCase()
  return `${code.slice(0, 4)}-${code.slice(4)}`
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
  /** The key in the link is not the request's key. */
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

// The existing `ph:v1:<one-time public key hex>:<base64 ciphertext and nonce>` envelope.
const SEALED = /^ph:v1:[0-9a-f]{64}:[A-Za-z0-9+/_=-]+$/

export interface WebAuthPayload {
  /** The whole token, sealed to the key from the link. */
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
