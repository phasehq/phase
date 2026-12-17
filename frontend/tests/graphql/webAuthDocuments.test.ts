import { readFileSync } from 'fs'
import { join } from 'path'

const read = (...path: string[]) => readFileSync(join(process.cwd(), 'graphql', ...path), 'utf8')
const flat = (document: string) => document.replace(/\s+/g, ' ')

const DEVICE_FIELDS = [
  'id',
  'name',
  'kind',
  'model',
  'chip',
  'os',
  'osVersion',
  'keyKind',
  'fingerprint',
]

/** The selection inside the braces that follow `field` in a flattened document. */
const selection = (document: string, field: string) => {
  const match = flat(document).match(new RegExp(`\\b${field}\\b[^{}]*\\{([^{}]*)\\}`))
  return match ? match[1].trim().split(' ') : null
}

describe('the login request the approval page loads', () => {
  const query = read('queries', 'webauth', 'getWebAuthSession.gql')

  test('is asked for by request id and link key, so only a link holder sees it', () => {
    expect(flat(query)).toContain('webAuthSession(sessionId: $sessionId, linkKey: $linkKey)')
    expect(flat(query)).toContain('query GetWebAuthSession($sessionId: ID!, $linkKey: String!)')
  })

  test("asks for the request's key, to check against the link, and for no secret", () => {
    expect(query).toMatch(/^\s+publicKey$/m)
    expect(query).not.toMatch(/cliPublicKey|sessionKey|wrappedPayload|pollSecret/)
  })

  test('reads what the page shows', () => {
    for (const field of [
      'requestedType',
      'tokenName',
      'requestedLifetime',
      'ipAddress',
      'status',
      'createdAt',
      'expiresAt',
    ])
      expect(query).toMatch(new RegExp(`^\\s+${field}\\s*$`, 'm'))
    expect(selection(query, 'client')).toEqual([
      'cliVersion',
      'os',
      'osVersion',
      'arch',
      'kind',
      'model',
      'chip',
      'modelId',
      'hostname',
      'user',
      'terminal',
      'aiTool',
      'ssh',
      'container',
      'ci',
    ])
    expect(selection(query, 'device')).toEqual(['name', 'keyKind', 'fingerprint'])
  })
})

describe('answering a login request', () => {
  test('approving hands over the sealed payload with the link key', () => {
    const mutation = flat(read('mutations', 'webauth', 'submitWebAuthToken.gql'))
    expect(mutation).toContain(
      'submitWebAuthToken(sessionId: $sessionId, wrappedPayload: $wrappedPayload, linkKey: $linkKey)'
    )
    expect(mutation).toContain('$sessionId: ID!, $wrappedPayload: String!, $linkKey: String!')
  })

  test('denying needs the link key too', () => {
    const mutation = flat(read('mutations', 'webauth', 'denyWebAuthSession.gql'))
    expect(mutation).toContain('denyWebAuthSession(sessionId: $sessionId, linkKey: $linkKey)')
    expect(mutation).toContain('$sessionId: ID!, $linkKey: String!')
  })
})

describe('pinning a new token to the device behind a request', () => {
  test.each([
    ['a personal access token', ['mutations', 'users', 'createUserToken.gql'], 'createUserToken'],
    [
      'a service account token made in the browser',
      ['mutations', 'service-accounts', 'createServiceAccountToken.gql'],
      'createServiceAccountToken',
    ],
    [
      'a service account token made on the server',
      ['mutations', 'service-accounts', 'createServerSideServiceAccountToken.gql'],
      'createServerSideServiceAccountToken',
    ],
  ])('%s takes both pin arguments, and both are optional', (_name, path, field) => {
    const mutation = flat(read(...path))
    expect(mutation).toMatch(/\$pinSessionId: ID(?!!)/)
    expect(mutation).toMatch(/\$pinSessionKey: String(?!!)/)
    const call = mutation.slice(mutation.indexOf(`${field}(`))
    expect(call).toContain('pinSessionId: $pinSessionId')
    expect(call).toContain('pinSessionKey: $pinSessionKey')
  })

  test('each of them returns the id of the token it made, so a failed login can remove it', () => {
    expect(selection(read('mutations', 'users', 'createUserToken.gql'), 'userToken')).toEqual([
      'id',
    ])
    expect(
      selection(read('mutations', 'service-accounts', 'createServiceAccountToken.gql'), 'token')
    ).toEqual(['id'])
    expect(
      selection(
        read('mutations', 'service-accounts', 'createServerSideServiceAccountToken.gql'),
        'token'
      )
    ).toEqual(['id'])
  })

  test('minting an Agent token takes the pin but never offline access', () => {
    const mutations = read('mutations', 'agents', 'manageAgents.gql')
    const mint = mutations.slice(
      mutations.indexOf('mutation MintAgentTokenOp'),
      mutations.indexOf('mutation RevokeAgentTokenOp')
    )
    expect(mint).toMatch(/pinSessionId: \$pinSessionId/)
    expect(mint).toMatch(/pinSessionKey: \$pinSessionKey/)
    expect(mint).not.toMatch(/offlineAccess/)
  })

  test('an Agent token made in the browser takes the pin, and sends its digest but never the token', () => {
    const mutations = read('mutations', 'agents', 'manageAgents.gql')
    const create = flat(
      mutations.slice(
        mutations.indexOf('mutation CreateAgentTokenOp'),
        mutations.indexOf('mutation RevokeAgentTokenOp')
      )
    )
    expect(create).toMatch(/\$pinSessionId: ID(?!!)/)
    expect(create).toMatch(/\$pinSessionKey: String(?!!)/)
    expect(create).toContain('pinSessionId: $pinSessionId')
    expect(create).toContain('pinSessionKey: $pinSessionKey')
    expect(create).not.toMatch(/offlineAccess/)
    for (const sent of ['tokenDigest', 'identityKey', 'wrappedKeyShare', 'signature'])
      expect(create).toContain(`$${sent}: String!`)
    expect(create).not.toMatch(/\$token\b|fullToken|wrapKey/)
    // The id of the token it made, so a failed login can remove it
    expect(selection(create, 'token')).toEqual(['id'])
  })
})

describe('the token lists', () => {
  test('personal access tokens say which device each is pinned to', () => {
    expect(selection(read('queries', 'users', 'getUserTokens.gql'), 'device')).toEqual(
      DEVICE_FIELDS
    )
  })

  test('service account tokens say which device each is pinned to', () => {
    expect(
      selection(read('queries', 'service-accounts', 'getServiceAccountTokens.gql'), 'device')
    ).toEqual(DEVICE_FIELDS)
  })
})
