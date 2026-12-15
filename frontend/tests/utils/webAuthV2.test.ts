import _sodium from 'libsodium-wrappers-sumo'
import { isSafeRedirectPath } from '@/utils/auth'
import { encryptAsymmetric } from '@/utils/crypto'
import {
  WEBAUTH_DEFAULT_LIFETIME,
  WEBAUTH_ERROR_CODES,
  WEBAUTH_MAX_LIFETIME,
  WEBAUTH_MIN_LIFETIME,
  WEBAUTH_PAYLOAD_MAX_BYTES,
  WEBAUTH_SEAL_PREFIX,
  WEBAUTH_TOKEN_KINDS,
  accountInitPathFor,
  buildWebAuthPayload,
  canPinToken,
  chooseWebAuthExpiry,
  defaultWebAuthOrganisation,
  describeLifetime,
  describeWebAuthExpiry,
  formatWebAuthExpiryDate,
  initialTokenKind,
  initialWebAuthExpiry,
  isLinksSessionKey,
  isRefusedByBackend,
  isRequestableLifetime,
  isSignedOutError,
  isWebAuthLifetime,
  loginPathFor,
  organisationSignInBlock,
  ownServiceAccountHandler,
  parseWebAuthLink,
  refusalMessage,
  sealForLogin,
  serviceAccountTokenRoute,
  shouldSaveWebAuthExpiry,
  summariseWebAuthExpiry,
  verificationCode,
  webAuthDeviceFacts,
  webAuthDeviceFlags,
  webAuthDeviceLine,
  webAuthDeviceName,
  webAuthErrorCode,
  webAuthExpiryOptions,
  webAuthExpiryTimestamp,
  webAuthLinkPath,
  webAuthRefusal,
  webAuthSealContext,
  webAuthRequestState,
} from '@/utils/webAuthV2'
import {
  SEALED_BY_THE_CLI,
  VECTOR_HOST,
  VECTOR_LINK_KEY,
  VECTOR_SESSION_ID,
  VECTOR_VERIFICATION_CODE,
  newLoginKeyPair,
  openSealedForLogin,
  vectorKeyPair,
} from '../helpers/webAuthXWing'

const SESSION_ID = 'Zk3vN0qXh2s8Jc4LwP1tQg'
// A link key: the BLAKE2b-256 hash of the CLI's one-time key
const KEY = VECTOR_LINK_KEY

const DAY = 86400

describe('parseWebAuthLink', () => {
  test('reads a request id followed by a link key', () => {
    expect(parseWebAuthLink([SESSION_ID, KEY])).toEqual({ sessionId: SESSION_ID, linkKey: KEY })
  })

  test('keeps the case of the request id', () => {
    const id = 'aAbBcCdDeEfFgGhH_-0189'
    expect(parseWebAuthLink([id, KEY])?.sessionId).toBe(id)
  })

  test.each([
    ['no parts', undefined],
    ['null', null],
    ['an empty path', []],
    ['the request id alone', [SESSION_ID]],
    ['a third part', [SESSION_ID, KEY, 'extra']],
    ['the parts the other way round', [KEY, SESSION_ID]],
    ['a request id that is too short', [SESSION_ID.slice(1), KEY]],
    ['a request id that is too long', [`${SESSION_ID}A`, KEY]],
    ['a request id with padding', [`${SESSION_ID.slice(0, 21)}=`, KEY]],
    ['a request id in plain base64', [`${SESSION_ID.slice(0, 21)}+`, KEY]],
    ['a request id with a slash', [`${SESSION_ID.slice(0, 21)}/`, KEY]],
    ['a key that was cut short', [SESSION_ID, KEY.slice(0, 63)]],
    ['a key that is too long', [SESSION_ID, `${KEY}0`]],
    ['a key in upper case', [SESSION_ID, KEY.toUpperCase()]],
    ['a key that is not hex', [SESSION_ID, `${KEY.slice(0, 63)}g`]],
    ['an empty key', [SESSION_ID, '']],
    ['a key that still has its percent-encoding', [SESSION_ID, `${KEY.slice(0, 61)}%61`]],
  ])('refuses %s', (_name, parts) => {
    expect(parseWebAuthLink(parts as string[] | null | undefined)).toBeNull()
  })

  test('refuses a link from an older CLI', () => {
    // The old login packs a port, a key and a name into one base64 segment
    const old = Buffer.from(`8002-${KEY}-nimish@laptop`).toString('base64')
    expect(parseWebAuthLink([old])).toBeNull()
  })

  test('refuses parts that are not text', () => {
    expect(parseWebAuthLink([SESSION_ID, 12 as unknown as string])).toBeNull()
    expect(parseWebAuthLink('ab' as unknown as string[])).toBeNull()
  })
})

describe('paths', () => {
  const link = { sessionId: SESSION_ID, linkKey: KEY }

  test('the link path is the path the CLI printed', () => {
    expect(webAuthLinkPath(link)).toBe(`/webauth/v2/${SESSION_ID}/${KEY}`)
  })

  test('the link path is one the Console will return to after sign-in', () => {
    expect(isSafeRedirectPath(webAuthLinkPath(link))).toBe(true)
    expect(
      isSafeRedirectPath(webAuthLinkPath({ sessionId: 'a-_b'.repeat(5) + 'AQ', linkKey: KEY }))
    ).toBe(true)
  })

  test('sign-in carries the link as callbackUrl', () => {
    const path = loginPathFor(webAuthLinkPath(link))
    expect(path).toBe(`/login?callbackUrl=%2Fwebauth%2Fv2%2F${SESSION_ID}%2F${KEY}`)
    expect(new URL(path, 'http://localhost').searchParams.get('callbackUrl')).toBe(
      webAuthLinkPath(link)
    )
  })

  test('account key setup carries the link as callbackUrl', () => {
    const path = accountInitPathFor('acme', webAuthLinkPath(link))
    expect(path.startsWith('/acme/account-init?callbackUrl=')).toBe(true)
    expect(new URL(path, 'http://localhost').searchParams.get('callbackUrl')).toBe(
      webAuthLinkPath(link)
    )
  })
})

describe('verificationCode', () => {
  const vector = { sessionId: VECTOR_SESSION_ID, linkKey: VECTOR_LINK_KEY }

  test('matches the vector shared with the CLI and the backend', async () => {
    expect(await verificationCode(vector)).toBe(VECTOR_VERIFICATION_CODE)
  })

  test('is BLAKE2b-256 of the purpose, the request id and the 32 link key bytes', async () => {
    await _sodium.ready
    const prefix = _sodium.from_string(`phase-webauth-code-v2\n${SESSION_ID}`)
    const input = new Uint8Array(prefix.length + 32)
    input.set(prefix)
    const blake = _sodium.to_hex(_sodium.crypto_generichash(32, input, null)).toUpperCase()
    const code = await verificationCode({ sessionId: SESSION_ID, linkKey: '0'.repeat(64) })
    expect(code).toBe(`${blake.slice(0, 4)}-${blake.slice(4, 8)}`)
    // The codes of earlier logins: SHA-256 of the key, then BLAKE2b-256 of the key alone
    expect(code).not.toBe('6668-7AAD')
    expect(await verificationCode(vector)).not.toBe('20F9-A7C3')
  })

  test('is eight upper-case hex digits in two groups', async () => {
    expect(await verificationCode({ sessionId: SESSION_ID, linkKey: 'ab'.repeat(32) })).toMatch(
      /^[0-9A-F]{4}-[0-9A-F]{4}$/
    )
  })

  test('changes with the key', async () => {
    expect(
      await verificationCode({ sessionId: SESSION_ID, linkKey: '0'.repeat(63) + '1' })
    ).not.toBe(await verificationCode({ sessionId: SESSION_ID, linkKey: '0'.repeat(64) }))
  })

  test('changes with the request id, whose case counts', async () => {
    const code = await verificationCode(vector)
    for (const sessionId of ['Zk3vN0qXh2s8Jc4LwP1tQh', 'zk3vN0qXh2s8Jc4LwP1tQg']) {
      expect(await verificationCode({ sessionId, linkKey: VECTOR_LINK_KEY })).not.toBe(code)
    }
  })

  test('refuses anything that is not a link key', async () => {
    const withKey = (linkKey: string) => verificationCode({ sessionId: SESSION_ID, linkKey })
    await expect(withKey(KEY.slice(0, 62))).rejects.toThrow()
    await expect(withKey(KEY.toUpperCase())).rejects.toThrow()
    // The request's own key is not what the code is made from
    await expect(withKey((await vectorKeyPair()).publicKey)).rejects.toThrow()
  })

  test('refuses anything that is not a request id', async () => {
    for (const sessionId of [
      '',
      SESSION_ID.slice(0, 21),
      SESSION_ID + 'A',
      'Zk3vN0qXh2s8Jc4LwP1tQ=',
      'Zk3vN0qXh2s8Jc4LwP1tQ+',
      'Zk3vN0qXh2s8Jc4LwP1t/g',
      'Zk3vN0qXh2s8Jc4LwP1tQ\n',
    ]) {
      await expect(verificationCode({ sessionId, linkKey: KEY })).rejects.toThrow()
    }
  })

  test('does not need crypto.subtle, which plain HTTP lacks', async () => {
    const subtle = Object.getOwnPropertyDescriptor(globalThis.crypto ?? {}, 'subtle')
    if (globalThis.crypto)
      Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true })
    try {
      expect(await verificationCode(vector)).toBe(VECTOR_VERIFICATION_CODE)
    } finally {
      if (globalThis.crypto) {
        if (subtle) Object.defineProperty(globalThis.crypto, 'subtle', subtle)
        else delete (globalThis.crypto as { subtle?: unknown }).subtle
      }
    }
  })
})

describe('webAuthRequestState', () => {
  test('a request the backend does not know has expired', () => {
    expect(webAuthRequestState(null)).toBe('expired')
    expect(webAuthRequestState(undefined)).toBe('expired')
  })

  test('reads the three statuses', () => {
    expect(webAuthRequestState({ status: 'pending' })).toBe('pending')
    expect(webAuthRequestState({ status: 'denied' })).toBe('denied')
    expect(webAuthRequestState({ status: 'complete' })).toBe('complete')
  })

  test('never offers the form for a status it does not know', () => {
    expect(webAuthRequestState({ status: 'PENDING' })).toBe('expired')
    expect(webAuthRequestState({ status: null })).toBe('expired')
    expect(webAuthRequestState({})).toBe('expired')
  })
})

describe('webAuthRefusal', () => {
  test('a request that is gone, denied or used says so, whatever the step', () => {
    for (const step of ['token', 'submit', 'deny'] as const) {
      expect(webAuthRefusal(step, 'expired')).toBe('expired')
      expect(webAuthRefusal(step, 'denied')).toBe('denied')
      expect(webAuthRefusal(step, 'complete')).toBe('complete')
    }
  })

  test('a pending request that refuses an answer was reached with the wrong key', () => {
    expect(webAuthRefusal('submit', 'pending')).toBe('invalid')
    expect(webAuthRefusal('deny', 'pending')).toBe('invalid')
  })

  test('a token that could not be made is tried again', () => {
    expect(webAuthRefusal('token', 'pending')).toBe('retry')
  })

  test("the backend's own reason comes first", () => {
    const { linkInvalid, expired, denied, alreadyApproved } = WEBAUTH_ERROR_CODES
    for (const step of ['token', 'submit', 'deny'] as const) {
      expect(webAuthRefusal(step, 'pending', linkInvalid)).toBe('invalid')
      expect(webAuthRefusal(step, 'pending', expired)).toBe('expired')
      expect(webAuthRefusal(step, 'pending', denied)).toBe('denied')
      expect(webAuthRefusal(step, 'pending', alreadyApproved)).toBe('complete')
    }
  })

  test('another reason on a pending request is not a bad link', () => {
    expect(webAuthRefusal('submit', 'pending', 'WEBAUTH_UNAVAILABLE')).toBe('retry')
    expect(webAuthRefusal('deny', 'pending', 'WEBAUTH_UNAVAILABLE')).toBe('retry')
    expect(webAuthRefusal('token', 'pending', 'WEBAUTH_NO_DEVICE')).toBe('retry')
  })

  test('another reason does not hide where the request stands', () => {
    expect(webAuthRefusal('submit', 'expired', 'WEBAUTH_UNAVAILABLE')).toBe('expired')
  })
})

describe('errors', () => {
  const refusal = (code?: string, message = 'No') => ({
    graphQLErrors: [{ message, extensions: code ? { code } : {} }],
    networkError: null,
  })
  const network = (statusCode?: number, message = 'Failed to fetch') => ({
    graphQLErrors: [],
    networkError: { statusCode, message },
  })

  test('tells a refusal from a backend that was not reached', () => {
    expect(isRefusedByBackend(refusal())).toBe(true)
    expect(isRefusedByBackend(network(500))).toBe(false)
    expect(isRefusedByBackend(new Error('boom'))).toBe(false)
    expect(isRefusedByBackend('Something went wrong: x')).toBe(false)
    expect(isRefusedByBackend(null)).toBe(false)
  })

  test('reads the login request code from a refusal', () => {
    expect(webAuthErrorCode(refusal('WEBAUTH_LINK_INVALID'))).toBe('WEBAUTH_LINK_INVALID')
    expect(webAuthErrorCode(refusal())).toBeNull()
    expect(webAuthErrorCode(refusal('SSO_REQUIRED'))).toBeNull()
    expect(webAuthErrorCode(network(403))).toBeNull()
    expect(webAuthErrorCode(undefined)).toBeNull()
    expect(
      webAuthErrorCode({
        graphQLErrors: [
          { message: 'a' },
          { message: 'b', extensions: { code: 'WEBAUTH_EXPIRED' } },
        ],
      })
    ).toBe('WEBAUTH_EXPIRED')
  })

  test('a 401 or 403 from the endpoint means the session has ended', () => {
    expect(isSignedOutError(network(403))).toBe(true)
    expect(isSignedOutError(network(401))).toBe(true)
    expect(
      isSignedOutError(network(undefined, 'Response not successful: Received status code 403'))
    ).toBe(true)
  })

  test('nothing else does', () => {
    expect(isSignedOutError(network(500))).toBe(false)
    expect(isSignedOutError(network(undefined, 'Failed to fetch'))).toBe(false)
    expect(isSignedOutError(network(500, 'took 403 ms'))).toBe(false)
    expect(isSignedOutError(refusal('WEBAUTH_EXPIRED', 'status 403'))).toBe(false)
    expect(isSignedOutError(new Error('403'))).toBe(false)
    expect(isSignedOutError(null)).toBe(false)
  })

  test("uses the backend's words for a refusal", () => {
    expect(refusalMessage(refusal(undefined, 'You cannot do that'), 'fallback')).toBe(
      'You cannot do that'
    )
    expect(refusalMessage(refusal(undefined, ''), 'fallback')).toBe('fallback')
    expect(refusalMessage(new Error('Choose a service account.'), 'fallback')).toBe(
      'Choose a service account.'
    )
    // The sealing helpers reject with a string
    expect(refusalMessage('Something went wrong: x', 'fallback')).toBe('fallback')
    expect(refusalMessage(undefined, 'fallback')).toBe('fallback')
  })
})

describe('organisationSignInBlock', () => {
  const org = (extra: object = {}) => ({ id: 'org-1', ...extra })
  const password = { authMethod: 'password', authSsoOrgId: null }
  const sso = (orgId: string) => ({ authMethod: 'sso', authSsoOrgId: orgId })

  test('an ordinary organisation is open to any session', () => {
    expect(organisationSignInBlock(org(), password)).toBeNull()
    expect(organisationSignInBlock(org(), sso('other'))).toBeNull()
  })

  test('an organisation that requires SSO needs a session from its own SSO', () => {
    expect(organisationSignInBlock(org({ requireSso: true }), password)).toBe('sso')
    expect(organisationSignInBlock(org({ requireSso: true }), sso('other'))).toBe('sso')
    expect(organisationSignInBlock(org({ requireSso: true }), sso('org-1'))).toBeNull()
    expect(organisationSignInBlock(org({ requireSso: true }), null)).toBe('sso')
  })

  test('a member managed by SCIM needs it too', () => {
    expect(organisationSignInBlock(org({ memberScimManaged: true }), password)).toBe('sso')
    expect(organisationSignInBlock(org({ memberScimManaged: true }), sso('org-1'))).toBeNull()
  })

  test('an organisation pending deletion is closed to everyone', () => {
    expect(organisationSignInBlock(org({ deletedAt: '2026-12-01T00:00:00Z' }), password)).toBe(
      'deleted'
    )
    expect(
      organisationSignInBlock(
        org({ deletedAt: '2026-12-01T00:00:00Z', requireSso: true }),
        sso('org-1')
      )
    ).toBe('deleted')
  })
})

describe('sign in as', () => {
  test('offers the three kinds with the agreed copy', () => {
    // In the order shown: Agent, service account, personal access token
    expect(WEBAUTH_TOKEN_KINDS).toEqual([
      { value: 'agent', title: 'Agent', line: 'For your AI coding harness' },
      {
        value: 'service_account',
        title: 'Service account',
        line: 'Scoped access to specific resources',
      },
      { value: 'personal', title: 'Personal access token', line: 'Carries your own permissions' },
    ])
  })

  describe('the organisation the page opens on', () => {
    const org = (id: string, role: string, extra: Record<string, unknown> = {}) => ({
      id,
      role: { name: role },
      ...extra,
    })
    const user = { authMethod: 'password', authSsoOrgId: null }

    test('the one chosen last time, when it can still be signed in to', () => {
      const all = [org('a', 'Owner'), org('b', 'Developer')]
      expect(defaultWebAuthOrganisation(all, user, 'b')!.id).toBe('b')
    })

    test('else the first the user owns', () => {
      const all = [org('a', 'Developer'), org('b', 'owner'), org('c', 'Owner')]
      expect(defaultWebAuthOrganisation(all, user, null)!.id).toBe('b')
      expect(defaultWebAuthOrganisation(all, user, 'gone')!.id).toBe('b')
    })

    test('else the first they can sign in to', () => {
      const all = [org('a', 'Admin'), org('b', 'Developer')]
      expect(defaultWebAuthOrganisation(all, user, null)!.id).toBe('a')
    })

    test('never one that needs SSO from this session or is being deleted', () => {
      const all = [
        org('a', 'Owner', { requireSso: true }),
        org('b', 'Owner', { deletedAt: '2026-12-01T00:00:00Z' }),
        org('c', 'Developer'),
      ]
      expect(defaultWebAuthOrganisation(all, user, 'a')!.id).toBe('c')
      expect(defaultWebAuthOrganisation(all.slice(0, 2), user, null)).toBeNull()
      expect(defaultWebAuthOrganisation([], user, null)).toBeNull()
    })

    describe('one where the account keys are set up comes first', () => {
      const keyed = (id: string, role: string) => org(id, role, { keyring: 'wrapped' })

      test('over one the user owns', () => {
        const all = [org('a', 'Owner', { keyring: '' }), keyed('b', 'Developer')]
        expect(defaultWebAuthOrganisation(all, user, null)!.id).toBe('b')
      })

      test('over the one chosen last time', () => {
        const all = [keyed('a', 'Developer'), org('b', 'Developer', { keyring: null })]
        expect(defaultWebAuthOrganisation(all, user, 'b')!.id).toBe('a')
      })

      test('and the usual order holds among those with keys', () => {
        const all = [keyed('a', 'Developer'), keyed('b', 'Owner'), keyed('c', 'Developer')]
        expect(defaultWebAuthOrganisation(all, user, null)!.id).toBe('b')
        expect(defaultWebAuthOrganisation(all, user, 'c')!.id).toBe('c')
      })

      test('when none has them, the usual order', () => {
        const all = [org('a', 'Developer', { keyring: '' }), org('b', 'Owner', { keyring: '' })]
        expect(defaultWebAuthOrganisation(all, user, null)!.id).toBe('b')
        expect(defaultWebAuthOrganisation(all, user, 'a')!.id).toBe('a')
      })

      test('but never one that cannot be signed in to', () => {
        const all = [
          org('a', 'Owner', { keyring: 'wrapped', requireSso: true }),
          org('b', 'Developer', { keyring: '' }),
        ]
        expect(defaultWebAuthOrganisation(all, user, null)!.id).toBe('b')
      })
    })
  })

  test('opens on what the CLI asked for', () => {
    expect(initialTokenKind('personal')).toBe('personal')
    expect(initialTokenKind('service_account')).toBe('service_account')
    expect(initialTokenKind('agent')).toBe('agent')
  })

  test('opens on the personal access token otherwise', () => {
    expect(initialTokenKind(null)).toBe('personal')
    expect(initialTokenKind(undefined)).toBe('personal')
    expect(initialTokenKind('')).toBe('personal')
    expect(initialTokenKind('service-account')).toBe('personal')
    expect(initialTokenKind('AGENT')).toBe('personal')
  })

  test('the pin box shows when the CLI has a device key, whatever is signed in as', () => {
    expect(canPinToken(true)).toBe(true)
    expect(canPinToken(false)).toBe(false)
  })
})

describe('serviceAccountTokenRoute', () => {
  const own = { wrappedKeyring: 'ph:v1:own', user: { self: true } }
  const other = { wrappedKeyring: 'ph:v1:other', user: { self: false } }

  test('a handler with their keyring unlocked makes the token in the browser', () => {
    const account = { handlers: [other, own], serverSideKeyManagementEnabled: true }
    expect(serviceAccountTokenRoute(account, true)).toBe('client')
    expect(ownServiceAccountHandler(account)).toBe(own)
  })

  test('the server makes it when it manages the keys', () => {
    expect(
      serviceAccountTokenRoute({ handlers: [other], serverSideKeyManagementEnabled: true }, true)
    ).toBe('server')
    // A handler whose keyring is still locked
    expect(
      serviceAccountTokenRoute({ handlers: [own], serverSideKeyManagementEnabled: true }, false)
    ).toBe('server')
  })

  test('there is no way otherwise', () => {
    expect(
      serviceAccountTokenRoute({ handlers: [other], serverSideKeyManagementEnabled: false }, true)
    ).toBeNull()
    expect(
      serviceAccountTokenRoute({ handlers: [own], serverSideKeyManagementEnabled: false }, false)
    ).toBeNull()
    expect(serviceAccountTokenRoute({ handlers: null }, true)).toBeNull()
    expect(serviceAccountTokenRoute({ handlers: [null] }, true)).toBeNull()
    expect(ownServiceAccountHandler({})).toBeNull()
  })
})

describe('lifetimes', () => {
  test('the CLI may ask for 60 seconds to ten years, in whole seconds', () => {
    expect(isRequestableLifetime(WEBAUTH_MIN_LIFETIME)).toBe(true)
    expect(isRequestableLifetime(WEBAUTH_MAX_LIFETIME)).toBe(true)
    expect(isRequestableLifetime(30 * DAY)).toBe(true)
    expect(WEBAUTH_MIN_LIFETIME).toBe(60)
    expect(WEBAUTH_MAX_LIFETIME).toBe(315360000)
  })

  test.each([0, 59, 315360001, -1, 60.5, NaN, Infinity, '3600', null, undefined, {}])(
    'the CLI may not ask for %p',
    (value) => {
      expect(isRequestableLifetime(value)).toBe(false)
    }
  )

  test('the page may also send Never', () => {
    expect(isWebAuthLifetime(0)).toBe(true)
    expect(isWebAuthLifetime(60)).toBe(true)
    expect(isWebAuthLifetime(59)).toBe(false)
    expect(isWebAuthLifetime(-0.5)).toBe(false)
    expect(isWebAuthLifetime(null)).toBe(false)
    expect(isWebAuthLifetime('0')).toBe(false)
  })

  test('reads as on the list', () => {
    expect(describeLifetime(0)).toBe('Never')
    expect(describeLifetime(DAY)).toBe('24 hours')
    expect(describeLifetime(7 * DAY)).toBe('7 days')
    expect(describeLifetime(90 * DAY)).toBe('90 days')
  })

  test('reads any other lifetime in its largest whole unit', () => {
    expect(describeLifetime(12 * 3600)).toBe('12 hours')
    expect(describeLifetime(3600)).toBe('1 hour')
    expect(describeLifetime(36 * 3600)).toBe('36 hours')
    expect(describeLifetime(14 * DAY)).toBe('14 days')
    expect(describeLifetime(2 * DAY)).toBe('2 days')
    expect(describeLifetime(90 * 60)).toBe('90 minutes')
    expect(describeLifetime(60)).toBe('1 minute')
    expect(describeLifetime(61)).toBe('61 seconds')
  })
})

describe('webAuthExpiryOptions', () => {
  const labels = (...others: (number | null | undefined)[]) =>
    webAuthExpiryOptions(...others).map((option) => option.label)

  test('offers 24 hours, 7 days, 30 days, 60 days, 90 days and Never', () => {
    expect(webAuthExpiryOptions()).toEqual([
      { lifetime: DAY, label: '24 hours' },
      { lifetime: 7 * DAY, label: '7 days' },
      { lifetime: 30 * DAY, label: '30 days' },
      { lifetime: 60 * DAY, label: '60 days' },
      { lifetime: 90 * DAY, label: '90 days' },
      { lifetime: 0, label: 'Never' },
    ])
  })

  test('adds what the CLI asked for as its own choice, in its place', () => {
    expect(labels(12 * 3600)).toEqual([
      '12 hours',
      '24 hours',
      '7 days',
      '30 days',
      '60 days',
      '90 days',
      'Never',
    ])
    expect(labels(14 * DAY)).toEqual([
      '24 hours',
      '7 days',
      '14 days',
      '30 days',
      '60 days',
      '90 days',
      'Never',
    ])
    expect(labels(365 * DAY)).toEqual([
      '24 hours',
      '7 days',
      '30 days',
      '60 days',
      '90 days',
      '365 days',
      'Never',
    ])
  })

  test('does not repeat a choice that is already on the list', () => {
    expect(labels(30 * DAY, 30 * DAY, 0)).toEqual(labels())
  })

  test('leaves out anything out of range', () => {
    expect(labels(59, -1, 1.5, null, undefined, WEBAUTH_MAX_LIFETIME + 1)).toEqual(labels())
  })
})

describe('initialWebAuthExpiry', () => {
  test("opens on the CLI's ask", () => {
    expect(initialWebAuthExpiry(30 * DAY, 7 * DAY)).toEqual({
      lifetime: 30 * DAY,
      source: 'requested',
      openedOn: 30 * DAY,
    })
  })

  test('else on the saved choice', () => {
    expect(initialWebAuthExpiry(null, 7 * DAY)).toEqual({
      lifetime: 7 * DAY,
      source: 'saved',
      openedOn: 7 * DAY,
    })
    // Never can be saved
    expect(initialWebAuthExpiry(undefined, 0)).toEqual({
      lifetime: 0,
      source: 'saved',
      openedOn: 0,
    })
  })

  test('else on 24 hours', () => {
    expect(WEBAUTH_DEFAULT_LIFETIME).toBe(DAY)
    expect(initialWebAuthExpiry(null, null)).toEqual({
      lifetime: DAY,
      source: 'default',
      openedOn: DAY,
    })
  })

  test('ignores an ask or a saved choice that is out of range', () => {
    expect(initialWebAuthExpiry(0, null).source).toBe('default')
    expect(initialWebAuthExpiry(59, 7 * DAY).source).toBe('saved')
    expect(initialWebAuthExpiry(null, 59).source).toBe('default')
    expect(initialWebAuthExpiry(null, 1.5).source).toBe('default')
  })
})

describe('shouldSaveWebAuthExpiry', () => {
  test('nothing is saved when the expiry was left alone', () => {
    expect(shouldSaveWebAuthExpiry(initialWebAuthExpiry(null, null))).toBe(false)
    expect(shouldSaveWebAuthExpiry(initialWebAuthExpiry(30 * DAY, null))).toBe(false)
    expect(shouldSaveWebAuthExpiry(initialWebAuthExpiry(null, 7 * DAY))).toBe(false)
  })

  test('a choice the user made themselves is saved', () => {
    const fromDefault = chooseWebAuthExpiry(initialWebAuthExpiry(null, null), 7 * DAY)
    expect(fromDefault).toEqual({ lifetime: 7 * DAY, source: 'chosen', openedOn: DAY })
    expect(shouldSaveWebAuthExpiry(fromDefault)).toBe(true)

    const fromRequested = chooseWebAuthExpiry(initialWebAuthExpiry(30 * DAY, null), 0)
    expect(shouldSaveWebAuthExpiry(fromRequested)).toBe(true)
  })

  test('going back to what the page opened on saves nothing', () => {
    const opened = initialWebAuthExpiry(30 * DAY, null)
    const back = chooseWebAuthExpiry(chooseWebAuthExpiry(opened, 7 * DAY), 30 * DAY)
    expect(back.source).toBe('chosen')
    expect(shouldSaveWebAuthExpiry(back)).toBe(false)
  })
})

describe('the resulting date', () => {
  const now = Date.UTC(2026, 11, 9, 12, 0, 0)

  test('is the lifetime from now, in milliseconds', () => {
    expect(webAuthExpiryTimestamp(DAY, now)).toBe(now + DAY * 1000)
    expect(webAuthExpiryTimestamp(60, now)).toBe(now + 60000)
  })

  test('is null for Never', () => {
    expect(webAuthExpiryTimestamp(0, now)).toBeNull()
  })

  test('defaults to the present', () => {
    const before = Date.now()
    const timestamp = webAuthExpiryTimestamp(DAY)!
    expect(timestamp).toBeGreaterThanOrEqual(before + DAY * 1000)
    expect(timestamp).toBeLessThanOrEqual(Date.now() + DAY * 1000)
  })

  test('reads as a day and a time, with the year only when it is not this one', () => {
    const at = (month: number, day: number, year = 2026) =>
      new Date(year, month, day, 13, 54).getTime()
    const today = at(11, 14)
    expect(describeWebAuthExpiry((at(11, 15) - today) / 1000, today)).toBe(
      'Expires Dec 15th, 1:54 PM'
    )
    expect(formatWebAuthExpiryDate(at(11, 1), today)).toBe('Dec 1st, 1:54 PM')
    expect(formatWebAuthExpiryDate(at(11, 22), today)).toBe('Dec 22nd, 1:54 PM')
    expect(formatWebAuthExpiryDate(at(11, 13), today)).toBe('Dec 13th, 1:54 PM')
    expect(formatWebAuthExpiryDate(at(0, 3, 2027), today)).toBe('Jan 3rd, 2027, 1:54 PM')
    expect(describeWebAuthExpiry(0, now)).toBe('Never expires')
    // The summary after approving says the same
    expect(summariseWebAuthExpiry(7 * DAY, now)).toBe(describeWebAuthExpiry(7 * DAY, now))
  })
})

describe('buildWebAuthPayload', () => {
  const sealed = (tail = 'AAAA') => `ph:xw1:${tail}`

  test('holds the sealed token, the sealed email, the pin and the lifetime', () => {
    const wrapped = buildWebAuthPayload({
      pss: sealed('cHNz'),
      email: sealed('ZW1haWw='),
      pinned: true,
      lifetime: 2592000,
    })
    expect(JSON.parse(wrapped)).toEqual({
      pss: sealed('cHNz'),
      email: sealed('ZW1haWw='),
      pinned: true,
      lifetime: 2592000,
    })
  })

  test('leaves the email out for a service account or an Agent', () => {
    const parsed = JSON.parse(buildWebAuthPayload({ pss: sealed(), pinned: false, lifetime: 0 }))
    expect(Object.keys(parsed)).toEqual(['pss', 'pinned', 'lifetime'])
    expect(parsed.pinned).toBe(false)
    expect(parsed.lifetime).toBe(0)
  })

  test('carries nothing else', () => {
    const wrapped = buildWebAuthPayload({
      pss: sealed(),
      pinned: false,
      lifetime: 86400,
      token: 'pss_user:v1:plain',
    } as Parameters<typeof buildWebAuthPayload>[0])
    expect(Object.keys(JSON.parse(wrapped)).sort()).toEqual(['lifetime', 'pinned', 'pss'])
    expect(wrapped).not.toContain('pss_user')
  })

  test('refuses a token or an email that is not sealed', () => {
    expect(() =>
      buildWebAuthPayload({ pss: 'pss_user:v1:abc', pinned: false, lifetime: 0 })
    ).toThrow()
    expect(() =>
      buildWebAuthPayload({ pss: sealed(), email: 'me@example.com', pinned: false, lifetime: 0 })
    ).toThrow()
    expect(() => buildWebAuthPayload({ pss: '', pinned: false, lifetime: 0 })).toThrow()
  })

  test('refuses a value sealed the way the login before this one sealed', async () => {
    await _sodium.ready
    const earlier = _sodium.to_hex(_sodium.crypto_kx_keypair().publicKey)
    const sealedTheEarlierWay = await encryptAsymmetric('pss_user:v1:abc', earlier)
    expect(sealedTheEarlierWay.startsWith('ph:v1:')).toBe(true)
    expect(() =>
      buildWebAuthPayload({ pss: sealedTheEarlierWay, pinned: false, lifetime: 0 })
    ).toThrow()
  })

  test('refuses a lifetime the backend would refuse', () => {
    for (const lifetime of [59, -1, 1.5, WEBAUTH_MAX_LIFETIME + 1, NaN])
      expect(() => buildWebAuthPayload({ pss: sealed(), pinned: false, lifetime })).toThrow()
  })

  test('refuses a payload over the size the backend accepts', () => {
    expect(WEBAUTH_PAYLOAD_MAX_BYTES).toBe(8192)
    expect(() =>
      buildWebAuthPayload({ pss: sealed('A'.repeat(9000)), pinned: false, lifetime: 0 })
    ).toThrow()
  })

  test('accepts what the sealing helper makes, and the CLI can open it', async () => {
    const cli = await newLoginKeyPair()
    const link = { sessionId: SESSION_ID, linkKey: cli.linkKey }
    // The longest token there is: an Agent's, with its keys
    const token = `pss_agent:v1:${'1'.repeat(64)}:${'2'.repeat(64)}:${'3'.repeat(64)}:${'4'.repeat(64)}`

    const wrapped = buildWebAuthPayload({
      pss: await sealForLogin(token, cli.publicKey, link, 'pss'),
      email: await sealForLogin(`${'n'.repeat(242)}@example.com`, cli.publicKey, link, 'email'),
      pinned: true,
      lifetime: 86400,
    })
    expect(wrapped.length).toBeLessThan(WEBAUTH_PAYLOAD_MAX_BYTES)
    expect(wrapped).not.toContain(token)

    const parsed = JSON.parse(wrapped)
    expect(await openSealedForLogin(parsed.pss, cli.privateKey, SESSION_ID, 'pss')).toBe(token)
    expect(await openSealedForLogin(parsed.email, cli.privateKey, SESSION_ID, 'email')).toBe(
      `${'n'.repeat(242)}@example.com`
    )
  })
})

describe("the request's key", () => {
  test('the vector key hashes to the vector link key', async () => {
    const cli = await vectorKeyPair()
    expect(cli.publicKey).toHaveLength(2432)
    // The first bytes of the key in libsodium's own test
    expect(cli.publicKey.startsWith('6f54098a0a0e641146614b6960ba60d8')).toBe(true)
    expect(cli.linkKey).toBe(VECTOR_LINK_KEY)
    expect(
      await isLinksSessionKey(cli.publicKey, { sessionId: SESSION_ID, linkKey: VECTOR_LINK_KEY })
    ).toBe(true)
  })

  test("a key the link does not stand for is not the link's key", async () => {
    const cli = await vectorKeyPair()
    const other = await newLoginKeyPair()
    const link = { sessionId: SESSION_ID, linkKey: cli.linkKey }

    expect(await isLinksSessionKey(other.publicKey, link)).toBe(false)
    // One character of the key changed
    const changed = cli.publicKey.slice(0, -1) + (cli.publicKey.endsWith('0') ? '1' : '0')
    expect(await isLinksSessionKey(changed, link)).toBe(false)
    for (const notAKey of [
      null,
      undefined,
      '',
      cli.linkKey,
      cli.publicKey.slice(2),
      cli.publicKey.toUpperCase(),
      cli.publicKey + 'ab',
    ])
      expect(await isLinksSessionKey(notAKey, link)).toBe(false)
  })
})

describe('sealForLogin', () => {
  const token = `pss_user:v1:${'1'.repeat(64)}:${'2'.repeat(64)}:${'3'.repeat(64)}:${'4'.repeat(64)}`

  test('says what a value is for: the purpose, the Console, the request and the field', () => {
    expect(webAuthSealContext('console.example.com', SESSION_ID, 'pss')).toBe(
      `phase-webauth-seal-v1\nconsole.example.com\n${SESSION_ID}\npss`
    )
    expect(webAuthSealContext('console.example.com', SESSION_ID, 'email')).toBe(
      `phase-webauth-seal-v1\nconsole.example.com\n${SESSION_ID}\nemail`
    )
  })

  test('seals for the Console the page is on, so a CLI sent to another host cannot open it', async () => {
    const cli = await newLoginKeyPair()
    const link = { sessionId: SESSION_ID, linkKey: cli.linkKey }
    const sealed = await sealForLogin(token, cli.publicKey, link, 'pss')

    expect(
      await openSealedForLogin(sealed, cli.privateKey, SESSION_ID, 'pss', window.location.hostname)
    ).toBe(token)
    await expect(
      openSealedForLogin(sealed, cli.privateKey, SESSION_ID, 'pss', 'console.example.net')
    ).rejects.toThrow()
  })

  test('makes ph:xw1: and an X-Wing ciphertext, a nonce and a box', async () => {
    const cli = await newLoginKeyPair()
    const sealed = await sealForLogin(
      token,
      cli.publicKey,
      { sessionId: SESSION_ID, linkKey: cli.linkKey },
      'pss'
    )

    expect(sealed.startsWith(WEBAUTH_SEAL_PREFIX)).toBe(true)
    expect(WEBAUTH_SEAL_PREFIX).toBe('ph:xw1:')
    const raw = _sodium.from_base64(sealed.slice(7), _sodium.base64_variants.ORIGINAL)
    expect(_sodium.crypto_kem_primitive()).toBe('xwing')
    expect(_sodium.crypto_kem_CIPHERTEXTBYTES).toBe(1120)
    expect(raw.length).toBe(1120 + 24 + token.length + 16)
    expect(sealed).not.toContain(token)
  })

  test('only the key it was sealed to opens it', async () => {
    const cli = await newLoginKeyPair()
    const other = await newLoginKeyPair()
    const link = { sessionId: SESSION_ID, linkKey: cli.linkKey }
    const sealed = await sealForLogin(token, cli.publicKey, link, 'pss')

    expect(await openSealedForLogin(sealed, cli.privateKey, SESSION_ID, 'pss')).toBe(token)
    await expect(openSealedForLogin(sealed, other.privateKey, SESSION_ID, 'pss')).rejects.toThrow()
  })

  test('a value opens only for the request and the field it was sealed for', async () => {
    const cli = await newLoginKeyPair()
    const link = { sessionId: SESSION_ID, linkKey: cli.linkKey }
    const sealed = await sealForLogin(token, cli.publicKey, link, 'pss')

    await expect(openSealedForLogin(sealed, cli.privateKey, SESSION_ID, 'email')).rejects.toThrow()
    await expect(
      openSealedForLogin(sealed, cli.privateKey, 'Aa1bB2cC3dD4eE5fF6gG7h', 'pss')
    ).rejects.toThrow()
  })

  test('a changed value does not open', async () => {
    const cli = await newLoginKeyPair()
    const link = { sessionId: SESSION_ID, linkKey: cli.linkKey }
    const sealed = await sealForLogin(token, cli.publicKey, link, 'pss')
    const raw = _sodium.from_base64(sealed.slice(7), _sodium.base64_variants.ORIGINAL)

    // One bit in the ML-KEM part, the X25519 part, the nonce and the box
    for (const at of [10, 1100, 1130, raw.length - 1]) {
      const changed = raw.slice()
      changed[at] ^= 1
      const again = 'ph:xw1:' + _sodium.to_base64(changed, _sodium.base64_variants.ORIGINAL)
      await expect(openSealedForLogin(again, cli.privateKey, SESSION_ID, 'pss')).rejects.toThrow()
    }
  })

  test('sealing twice gives two different values', async () => {
    const cli = await newLoginKeyPair()
    const link = { sessionId: SESSION_ID, linkKey: cli.linkKey }
    expect(await sealForLogin(token, cli.publicKey, link, 'pss')).not.toBe(
      await sealForLogin(token, cli.publicKey, link, 'pss')
    )
  })

  test('seals nothing to a key the link does not stand for', async () => {
    const cli = await newLoginKeyPair()
    const swapped = await newLoginKeyPair()
    const link = { sessionId: SESSION_ID, linkKey: cli.linkKey }

    // A backend that handed over another key, or one that is no key at all
    await expect(sealForLogin(token, swapped.publicKey, link, 'pss')).rejects.toThrow(
      'not the one in the link'
    )
    await expect(sealForLogin(token, '', link, 'pss')).rejects.toThrow('not the one in the link')
    await expect(sealForLogin(token, cli.linkKey, link, 'pss')).rejects.toThrow(
      'not the one in the link'
    )
  })

  test("opens what the CLI's own Go code sealed to the vector key", async () => {
    const cli = await vectorKeyPair()

    expect(
      await openSealedForLogin(
        SEALED_BY_THE_CLI.pss.sealed,
        cli.privateKey,
        VECTOR_SESSION_ID,
        'pss',
        VECTOR_HOST
      )
    ).toBe(SEALED_BY_THE_CLI.pss.plaintext)
    expect(
      await openSealedForLogin(
        SEALED_BY_THE_CLI.email.sealed,
        cli.privateKey,
        VECTOR_SESSION_ID,
        'email',
        VECTOR_HOST
      )
    ).toBe(SEALED_BY_THE_CLI.email.plaintext)
    // Each was sealed for its own field
    await expect(
      openSealedForLogin(
        SEALED_BY_THE_CLI.pss.sealed,
        cli.privateKey,
        VECTOR_SESSION_ID,
        'email',
        VECTOR_HOST
      )
    ).rejects.toThrow()
  })
})

describe('the device card', () => {
  const session = {
    ipAddress: '203.0.113.7',
    client: {
      cliVersion: '2.5.0',
      os: 'macOS',
      osVersion: '27.2.1',
      arch: 'arm64',
      kind: 'laptop',
      model: 'MacBook Pro',
      chip: 'Apple M3 Max',
      modelId: 'Mac15,9',
      hostname: 'Nimishs-MacBook-Pro.local',
      user: 'nimish',
      terminal: 'iTerm',
      aiTool: '',
      ssh: false,
      container: false,
      ci: false,
    },
    device: {
      name: "Nimish's MacBook Pro",
      keyKind: 'secure_enclave',
      fingerprint: '0123456789abcdef',
    },
  }

  test("is named after the device, else the machine's hostname", () => {
    expect(webAuthDeviceName(session)).toBe("Nimish's MacBook Pro")
    expect(webAuthDeviceName({ ...session, device: null })).toBe('Nimishs-MacBook-Pro.local')
    expect(webAuthDeviceName({})).toBe('Unknown device')
    expect(webAuthDeviceName({ client: { hostname: '  ' } })).toBe('Unknown device')
  })

  test('shows the model, the chip and the system', () => {
    expect(webAuthDeviceLine(session)).toBe('MacBook Pro · Apple M3 Max · macOS 27.2.1')
    expect(webAuthDeviceLine({ client: { os: 'Ubuntu', osVersion: '24.04' } })).toBe('Ubuntu 24.04')
    expect(webAuthDeviceLine({ client: { model: 'Dell XPS 13', os: 'Linux' } })).toBe(
      'Dell XPS 13 · Linux'
    )
    expect(webAuthDeviceLine({})).toBe('')
  })

  test('shows only the address the request came from', () => {
    expect(webAuthDeviceFacts(session)).toEqual([{ label: 'IP address', value: '203.0.113.7' }])
  })

  test('leaves out what the CLI did not send', () => {
    expect(webAuthDeviceFacts({ ipAddress: ' ' })).toEqual([])
    expect(webAuthDeviceFacts({})).toEqual([])
  })

  test('flags a session that is not a person at their own terminal', () => {
    expect(webAuthDeviceFlags(session)).toEqual([])
    expect(
      webAuthDeviceFlags({ client: { ssh: true, container: true, ci: true, aiTool: 'helper' } })
    ).toEqual(['SSH session', 'Container', 'CI', 'AI coding tool: helper'])
    expect(webAuthDeviceFlags({})).toEqual([])
  })
})
