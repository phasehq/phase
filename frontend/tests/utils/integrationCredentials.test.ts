import {
  agentUseSummary,
  canonicalIntegrationId,
  groupIntegrationCredentials,
  integrationCredentialHref,
  integrationMatchesSearch,
  userCanOnCredential,
  type IntegrationCredentialSummary,
} from '@/utils/integrationCredentials'

const credential = (
  overrides: Partial<IntegrationCredentialSummary> &
    Pick<IntegrationCredentialSummary, 'id' | 'name'>
): IntegrationCredentialSummary => ({
  provider: { id: 'github', name: 'GitHub' },
  createdAt: '2026-09-01T12:00:00Z',
  updatedAt: '2026-09-02T12:00:00Z',
  syncCount: 0,
  agentConnectionCount: 0,
  ...overrides,
})

test('canonicalises both AWS authentication methods as one integration', () => {
  expect(canonicalIntegrationId('aws')).toBe('aws')
  expect(canonicalIntegrationId('AWS_ASSUME_ROLE')).toBe('aws')

  const groups = groupIntegrationCredentials([
    credential({
      id: 'access-keys',
      name: 'AWS access keys',
      provider: { id: 'aws', name: 'AWS' },
      syncCount: 2,
    }),
    credential({
      id: 'assume-role',
      name: 'AWS role',
      provider: { id: 'aws_assume_role', name: 'AWS Assume Role' },
      agentConnectionCount: 3,
    }),
  ])

  expect(groups).toHaveLength(1)
  expect(groups[0]).toMatchObject({
    id: 'aws',
    name: 'AWS',
    credentialCount: 2,
    syncCount: 2,
    agentConnectionCount: 3,
    usageCount: 5,
  })
})

test('uses the earliest created time, latest updated time, and stable provider order', () => {
  const groups = groupIntegrationCredentials([
    credential({ id: 'github', name: 'GitHub', createdAt: '2026-09-03T12:00:00Z' }),
    credential({
      id: 'aws-new',
      name: 'AWS new',
      provider: { id: 'aws', name: 'AWS' },
      createdAt: '2026-09-04T12:00:00Z',
      updatedAt: '2026-09-06T12:00:00Z',
    }),
    credential({
      id: 'aws-old',
      name: 'AWS old',
      provider: { id: 'aws_assume_role', name: 'AWS Assume Role' },
      createdAt: '2026-08-30T12:00:00Z',
      updatedAt: '2026-09-01T12:00:00Z',
    }),
  ])

  expect(groups.map((group) => group.name)).toEqual(['AWS', 'GitHub'])
  expect(groups[0].createdAt).toBe('2026-08-30T12:00:00Z')
  expect(groups[0].updatedAt).toBe('2026-09-06T12:00:00Z')
  expect(groups[0].credentials.map((item) => item.id)).toEqual(['aws-new', 'aws-old'])
})

test('searches integration and credential names', () => {
  const [group] = groupIntegrationCredentials([
    credential({ id: 'prod', name: 'Production deployer' }),
  ])

  expect(integrationMatchesSearch(group, 'github')).toBe(true)
  expect(integrationMatchesSearch(group, 'deployer')).toBe(true)
  expect(integrationMatchesSearch(group, 'aws')).toBe(false)
})

test('builds a credential deep link using the canonical provider group', () => {
  expect(
    integrationCredentialHref('phase dev', {
      id: 'role/production',
      provider: { id: 'AWS_ASSUME_ROLE', name: 'AWS Assume Role' },
    })
  ).toBe('/phase%20dev/integrations?provider=aws&credential=role%2Fproduction')
})

describe('Connection credentials', () => {
  const role = (permissions: Record<string, string[]>) =>
    JSON.stringify({ permissions, app_permissions: {}, global_access: false })
  const connection = { purpose: 'connection' }

  test('need the same action on Agent Connections as well', () => {
    const credentialsOnly = role({ IntegrationCredentials: ['read', 'update', 'delete'] })
    const both = role({
      IntegrationCredentials: ['read', 'update', 'delete'],
      AgentConnections: ['read', 'update'],
    })

    expect(userCanOnCredential(credentialsOnly, 'update', { purpose: 'integration' })).toBe(true)
    expect(userCanOnCredential(credentialsOnly, 'update', {})).toBe(true)
    expect(userCanOnCredential(credentialsOnly, 'update', connection)).toBe(false)
    expect(userCanOnCredential(both, 'update', connection)).toBe(true)
    expect(userCanOnCredential(both, 'delete', connection)).toBe(false)
    expect(userCanOnCredential(role({ AgentConnections: ['update'] }), 'update', connection)).toBe(
      false
    )
  })

  test('name the first three Agents that use them and count the rest', () => {
    const agents = (...names: string[]) => names.map((name) => ({ id: `id-${name}`, name }))
    const summary = (named: string[], hiddenCount = 0) =>
      agentUseSummary({
        id: 'c',
        name: 'c',
        ...connection,
        agentUse: { agents: agents(...named), hiddenCount },
      })

    expect(summary([])).toEqual({ total: 0, named: [], more: 0, moreNames: [] })
    expect(summary(['A', 'B'])).toEqual({
      total: 2,
      named: agents('A', 'B'),
      more: 0,
      moreNames: [],
    })
    expect(summary(['A', 'B', 'C', 'D', 'E'], 1)).toEqual({
      total: 6,
      named: agents('A', 'B', 'C'),
      more: 3,
      moreNames: ['D', 'E'],
    })
    expect(summary([], 2)).toEqual({ total: 2, named: [], more: 2, moreNames: [] })
    // Nothing to say for a credential saved for syncs, or when the use is withheld
    expect(agentUseSummary({ id: 'c', name: 'c', purpose: 'integration' })).toBeNull()
    expect(agentUseSummary({ id: 'c', name: 'c', ...connection, agentUse: null })).toBeNull()
  })
})
