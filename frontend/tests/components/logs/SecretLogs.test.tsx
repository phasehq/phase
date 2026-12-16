import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { NetworkStatus, useQuery } from '@apollo/client'
import { ApiSecretEventEventTypeChoices, MemberType } from '@/apollo/graphql'
import SecretLogs from '@/components/logs/SecretLogs'

jest.mock('@/graphql/queries/secrets/getAppSecretsLogs.gql', () => ({
  GetAppSecretsLogs: 'GetAppSecretsLogs',
}))
jest.mock('@/graphql/queries/secrets/getSecretReadEventSecrets.gql', () => ({
  GetSecretReadEventSecrets: 'GetSecretReadEventSecrets',
}))
jest.mock('@/graphql/queries/apps/getAppAccounts.gql', () => ({
  GetAppAccounts: 'GetAppAccounts',
}))
jest.mock('@/graphql/queries/secrets/getAppEnvironments.gql', () => ({
  GetAppEnvironments: 'GetAppEnvironments',
}))
jest.mock('@/graphql/queries/apps/getAppAgentAccess.gql', () => ({
  GetAppAgentAccess: 'GetAppAgentAccess',
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useQuery: jest.fn(),
}))
jest.mock('@/contexts/keyringContext', () => ({
  KeyringContext: jest
    .requireActual<typeof React>('react')
    .createContext({ keyring: { publicKey: 'public', privateKey: 'private' } }),
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof React>('react')
    .createContext({ activeOrganisation: { id: 'org-1', name: 'acme' } }),
}))
jest.mock('@/hooks/useAppPermissions', () => ({
  useAppPermissions: () => ({ hasPermission: () => true }),
}))
jest.mock('@/hooks/useResponsiveColSpan', () => ({ useResponsiveColSpan: () => 6 }))
jest.mock('next/navigation', () => ({ useParams: () => ({ team: 'acme' }) }))
jest.mock('reaviz', () => ({ Count: ({ to }: { to: number }) => <span>{to}</span> }))
// The account picker alone is stood in for: it lists every option, and a click picks one
jest.mock('@headlessui/react', () => {
  const { createContext, useContext } = jest.requireActual<typeof React>('react')
  const Pick = createContext<(value: unknown) => void>(() => {})
  const Combobox = Object.assign(
    ({ onChange, children }: any) => (
      <Pick.Provider value={onChange}>{children({ open: true })}</Pick.Provider>
    ),
    {
      Input: ({ placeholder }: any) => <input placeholder={placeholder} readOnly />,
      Button: () => null,
      Options: ({ children }: any) => <>{children}</>,
      Option: ({ value, children }: any) => {
        const pick = useContext(Pick)
        return (
          <div role="option" aria-selected={false} onClick={() => pick(value)}>
            {children({ active: false, selected: false })}
          </div>
        )
      },
    }
  )
  return { ...jest.requireActual('@headlessui/react'), Combobox }
})
// Ciphertext here is the plain text behind "enc:"
jest.mock('@/utils/crypto', () => ({
  getUserKxPublicKey: jest.fn(async () => 'kx-public'),
  getUserKxPrivateKey: jest.fn(async () => 'kx-private'),
  envKeyring: jest.fn(async () => ({ publicKey: 'env-public', privateKey: 'env-private' })),
  decryptAsymmetric: jest.fn(async (ciphertext: string) => ciphertext.replace('enc:', '')),
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
globalThis.structuredClone ??= (value: unknown) => JSON.parse(JSON.stringify(value))
Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
  configurable: true,
  value: jest.fn(),
})
Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] })

const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

const PAGE_SIZE = 25

const environment = {
  __typename: 'EnvironmentType',
  id: 'env-1',
  envType: 'PROD',
  name: 'Production',
}

const entry = {
  __typename: 'SecretLogEntryType',
  value: '',
  comment: '',
  timestamp: '2026-12-01T10:00:00+00:00',
  ipAddress: '10.0.0.1',
  userAgent: 'phase-cli',
  actorDeleted: false,
  user: null,
  agent: null,
  serviceToken: null,
  serviceAccount: null,
  serviceAccountToken: null,
  eventType: ApiSecretEventEventTypeChoices.R,
  environment,
}

// A member's fetch: one entry in the read log for all the secrets it returned
const memberFetch = {
  ...entry,
  id: 'fetch-1',
  path: null,
  key: '',
  version: null,
  user: { email: 'ada@example.com', username: 'ada', fullName: 'Ada Lovelace', avatarUrl: null },
  secretCount: 3,
  secret: null,
}

// An Agent's read: one event per secret, naming the Agent, its Workflow and its token
const agentRead = (id: string) => ({
  ...entry,
  id,
  path: '/',
  key: 'enc:DATABASE_URL',
  version: 2,
  agent: {
    __typename: 'SecretEventAgentType',
    id: 'agent-1',
    name: 'Deploy Agent',
    harnessType: 'codex',
    deleted: false,
    workflow: { id: 'workflow-1', name: 'Deploys' },
    token: { id: 'token-1', name: 'ci-runner' },
  },
  secretCount: 1,
  secret: { __typename: 'SecretType', id: 'secret-1', path: '/' },
})

const fetchedSecrets = {
  secretReadEventSecrets: ['API_KEY', 'DATABASE_URL', 'STRIPE_KEY'].map((key, index) => ({
    __typename: 'ReadEventSecretType',
    secretId: `secret-${index}`,
    key: `enc:${key}`,
    path: '/',
    version: index + 1,
    deleted: false,
  })),
}

const answers: Record<string, unknown> = {
  GetSecretReadEventSecrets: fetchedSecrets,
  GetAppAccounts: { appUsers: [], appServiceAccounts: [] },
  GetAppEnvironments: { appEnvironments: [] },
  GetAppAgentAccess: {
    appAgentAccess: [{ agent: { id: 'agent-1', name: 'Deploy Agent' } }],
  },
}

describe('SecretLogs', () => {
  let container: HTMLDivElement
  let root: Root
  let fetchMore: jest.Mock

  const render = async (logs: unknown[]) => {
    const data = {
      secretLogs: { logs, count: logs.length },
      environmentKeys: [{ id: 'key-1', wrappedSeed: 'seed', environment: { id: 'env-1' } }],
    }
    ;(useQuery as jest.Mock).mockImplementation((query: string) => ({
      data: query === 'GetAppSecretsLogs' ? data : answers[query],
      loading: false,
      fetchMore,
      refetch: jest.fn(),
      networkStatus: NetworkStatus.ready,
    }))
    await act(async () => root.render(<SecretLogs app="app-1" />))
    await act(async () => {
      await settle()
    })
  }

  const rowWith = (text: string) =>
    Array.from(container.querySelectorAll<HTMLElement>('tbody tr')).find((row) =>
      row.textContent?.includes(text)
    )!
  const open = async (row: HTMLElement) => {
    await act(async () => {
      row.click()
      await settle()
    })
    return row.nextElementSibling as HTMLElement
  }
  const buttonNamed = (name: string) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
      button.textContent?.includes(name)
    )

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    fetchMore = jest.fn()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  test("lists a member's fetch as one entry beside an Agent's read of one secret", async () => {
    await render([memberFetch, agentRead('event-1')])

    const fetchRow = rowWith('Read 3 secrets')
    expect(fetchRow.textContent).toContain('Ada Lovelace')
    expect(fetchRow.querySelector('a')).toBeNull()

    const agentRow = rowWith('Read secret')
    expect(agentRow.textContent).toContain('DATABASE_URL')
    const actor = agentRow.querySelector('a')!
    expect(actor.textContent).toBe('Deploy Agent')
    expect(actor.getAttribute('href')).toBe('/acme/agents/agent-1')
  })

  test('names the Workflow and token of an Agent read, and the secrets of a fetch', async () => {
    await render([memberFetch, agentRead('event-1')])

    const agentPanel = await open(rowWith('Read secret'))
    expect(agentPanel.textContent).toContain('WorkflowDeploys')
    expect(agentPanel.textContent).toContain('Tokenci-runner')
    expect(agentPanel.textContent).toContain('View this secret')

    const fetchPanel = await open(rowWith('Read 3 secrets'))
    expect(useQuery).toHaveBeenCalledWith('GetSecretReadEventSecrets', {
      variables: { appId: 'app-1', environmentId: 'env-1', logId: 'fetch-1' },
    })
    expect(Array.from(fetchPanel.querySelectorAll('li')).map((item) => item.textContent)).toEqual([
      'API_KEYv1',
      'DATABASE_URLv2',
      'STRIPE_KEYv3',
    ])
    expect(fetchPanel.textContent).not.toContain('Workflow')
    expect(fetchPanel.textContent).not.toContain('View this secret')
  })

  test('starts the list over when an Agent is picked in the filter', async () => {
    fetchMore.mockResolvedValue({ data: { secretLogs: { logs: [] } } })
    await render(Array.from({ length: PAGE_SIZE }, (_, n) => agentRead(`event-${n}`)))

    // A short page ends the list
    await act(async () => {
      buttonNamed('Load more')!.click()
      await settle()
    })
    expect(buttonNamed('Load more')).toBeUndefined()
    expect(container.textContent).toContain('No more logs to show')

    await act(async () => {
      buttonNamed('Filter')!.click()
      await settle()
    })
    const option = Array.from(container.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent === 'Deploy Agent'
    )!
    await act(async () => {
      option.click()
      await settle()
    })

    const logsQueries = (useQuery as jest.Mock).mock.calls.filter(
      ([query]) => query === 'GetAppSecretsLogs'
    )
    expect(logsQueries.at(-1)[1].variables).toMatchObject({
      memberId: 'agent-1',
      memberType: MemberType.Agent,
    })
    expect(buttonNamed('Load more')).toBeDefined()
    expect(container.textContent).not.toContain('No more logs to show')
  })
})
