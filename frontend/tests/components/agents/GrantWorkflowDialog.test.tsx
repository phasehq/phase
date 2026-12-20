import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useApolloClient, useMutation } from '@apollo/client'
import { toast } from 'react-toastify'
import { GrantWorkflowDialog } from '@/components/agents/AgentDialogs'
import { EditGrantExpiryDialog, ExpiredConnections } from '@/components/agents/AgentGrantExtras'
import { toLocalInputValue } from '@/utils/agents/accessDuration'
import { buttonNamed, settle } from './customConnectionTestKit'

jest.mock('@/graphql/mutations/agents/manageAgents.gql', () => ({
  GrantAgentWorkflowOp: 'grant',
}))
jest.mock('@/graphql/mutations/agents/manageAgentAssets.gql', () => ({}))
jest.mock('@/graphql/queries/organisation/getOrganisationPlan.gql', () => ({
  GetOrganisationPlan: Symbol('GetOrganisationPlan'),
}))
// The member's own environment keys, wrapped for the Agent. Tested with the hook itself.
const mockWrapEnvironmentKeys = jest.fn()
jest.mock('@/hooks/useAgentKeys', () => ({
  useNewAgentKeys: () => jest.fn(),
  useAgentEnvironmentKeys: () => ({
    wrapEnvironmentKeys: mockWrapEnvironmentKeys,
    wrapping: false,
  }),
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof import('react')>('react')
    .createContext({ activeOrganisation: undefined }),
}))
jest.mock('@/components/settings/organisation/UpsellDialog', () => ({
  UpsellDialog: () => null,
}))
jest.mock('@/components/settings/organisation/PlanLabel', () => ({
  PlanLabel: () => null,
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useApolloClient: jest.fn(),
  useMutation: jest.fn(),
  useQuery: jest.fn(),
}))
jest.mock('@/components/common/GenericDialog', () =>
  jest.requireActual('./customConnectionTestKit').dialogMock()
)
jest.mock('@/components/agents/AgentSelect', () =>
  jest.requireActual('./customConnectionTestKit').selectMock()
)
jest.mock('react-toastify', () => ({ toast: { error: jest.fn(), success: jest.fn() } }))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const github = { id: 'connection-1', name: 'GitHub', serviceType: 'http' }
const postgres = { id: 'connection-2', name: 'Database', serviceType: 'postgresql' }
const environments = [
  { id: 'env-1', name: 'Development' },
  { id: 'env-2', name: 'Production' },
]
// An app Connection: the app's secrets are end-to-end encrypted unless it has server-side encryption
const appSecrets = (sseEnabled: boolean) => ({
  id: 'connection-3',
  name: 'orders secrets',
  serviceType: 'phase_app',
  app: { id: 'app-1', name: 'orders', sseEnabled },
  environments,
})
const agent = { identityKey: 'agent-identity-key' }
const KEYS = [
  {
    environmentId: 'env-1',
    identityKey: 'env-1-key',
    wrappedSeed: 'seed-1',
    wrappedSalt: 'salt-1',
  },
  {
    environmentId: 'env-2',
    identityKey: 'env-2-key',
    wrappedSeed: 'seed-2',
    wrappedSalt: 'salt-2',
  },
]
const SERVER_READS =
  "Server-side key management is on for this Agent, so Phase's servers can read this app's secrets through it."

describe('granting a Connection to a Workflow', () => {
  let container: HTMLDivElement
  let root: Root
  let grant: jest.Mock

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    grant = jest.fn().mockResolvedValue({ data: {} })
    ;(useMutation as jest.Mock).mockReturnValue([grant, { loading: false }])
    mockWrapEnvironmentKeys.mockResolvedValue(KEYS)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const render = async (
    connections: React.ComponentProps<typeof GrantWorkflowDialog>['connections'] = [
      github,
      postgres,
    ],
    forAgent: React.ComponentProps<typeof GrantWorkflowDialog>['agent'] = agent
  ) => {
    await act(async () =>
      root.render(
        <GrantWorkflowDialog workflowId="workflow-1" agent={forAgent} connections={connections} />
      )
    )
    await act(async () => buttonNamed(container, 'Add Connection')!.click())
  }
  const choose = async (id: string, value: string) =>
    act(async () => {
      const element = container.querySelector<HTMLSelectElement>(`select[id="${id}"]`)!
      element.value = value
      element.dispatchEvent(new Event('change', { bubbles: true }))
    })
  const submit = async () => {
    await act(async () => buttonNamed(container, 'Grant access')!.click())
    await settle(() => grant.mock.calls.length > 0)
    return grant.mock.calls[0][0].variables
  }

  test('a chosen Connection that disappears is cleared, not swapped for another', async () => {
    await render()
    await choose('workflow-grant-connection', 'connection-2')
    await choose('workflow-grant-ends', '8h')
    await act(async () =>
      root.render(
        <GrantWorkflowDialog workflowId="workflow-1" agent={agent} connections={[github]} />
      )
    )
    expect(buttonNamed(container, 'Grant access')!.disabled).toBe(true)
    // A later refresh of the list does not fill it in either.
    await act(async () =>
      root.render(
        <GrantWorkflowDialog workflowId="workflow-1" agent={agent} connections={[github]} />
      )
    )
    expect(buttonNamed(container, 'Grant access')!.disabled).toBe(true)
    expect(grant).not.toHaveBeenCalled()
  })

  test('access lasts until revoked unless something else is picked', async () => {
    await render()
    expect(
      container.querySelector<HTMLSelectElement>('select[id="workflow-grant-ends"]')!.value
    ).toBe('forever')
    expect(container.textContent).toContain('until a member revokes it')

    // No expiry is sent, so a new grant has none.
    expect(await submit()).toEqual({
      workflowId: 'workflow-1',
      connectionId: 'connection-1',
      createOnly: true,
    })
    // A third-party Connection lends no app's secrets, so no environment keys go with it
    expect(mockWrapEnvironmentKeys).not.toHaveBeenCalled()
  })

  describe("an app's secrets", () => {
    test("an end-to-end encrypted app is granted with each environment's key wrapped for the Agent", async () => {
      await render([appSecrets(false)])

      expect(await submit()).toEqual({
        workflowId: 'workflow-1',
        connectionId: 'connection-3',
        createOnly: true,
        environmentKeys: KEYS,
      })
      expect(mockWrapEnvironmentKeys).toHaveBeenCalledTimes(1)
      expect(mockWrapEnvironmentKeys).toHaveBeenCalledWith(
        'app-1',
        ['env-1', 'env-2'],
        [{ identityKey: 'agent-identity-key' }]
      )
    })

    test('an app with server-side encryption is granted without any keys', async () => {
      await render([appSecrets(true)])

      expect(await submit()).toEqual({
        workflowId: 'workflow-1',
        connectionId: 'connection-3',
        createOnly: true,
      })
      expect(mockWrapEnvironmentKeys).not.toHaveBeenCalled()
    })

    test('nothing is granted when the keys cannot be wrapped, and the reason is shown', async () => {
      const reason = 'You can give an Agent only the environments you can access.'
      mockWrapEnvironmentKeys.mockRejectedValue(new Error(reason))
      await render([appSecrets(false)])

      await act(async () => buttonNamed(container, 'Grant access')!.click())
      await settle(() => !!container.querySelector('[role="alert"]'))

      expect(grant).not.toHaveBeenCalled()
      expect(container.querySelector('[role="alert"]')!.textContent).toBe(reason)
      expect(toast.success).not.toHaveBeenCalled()
    })

    test("says Phase's servers can read it only for an end-to-end app and an Agent whose key the server holds", async () => {
      await render([appSecrets(false)], { ...agent, serverSideKeyManagementEnabled: true })
      expect(container.textContent).toContain(SERVER_READS)

      for (const [sseEnabled, serverSideKeyManagementEnabled] of [
        [false, false],
        [true, true],
      ]) {
        await render([appSecrets(sseEnabled)], { ...agent, serverSideKeyManagementEnabled })
        expect(container.textContent).not.toContain(SERVER_READS)
      }
      await render([github], { ...agent, serverSideKeyManagementEnabled: true })
      expect(container.textContent).not.toContain(SERVER_READS)
    })
  })

  test('granting again asks for a new grant only, and says why when one was made meanwhile', async () => {
    const reason = 'This Workflow already has this Connection. Reload to see the current state.'
    grant.mockRejectedValue(new Error(reason))
    await act(async () =>
      root.render(
        <GrantWorkflowDialog
          workflowId="workflow-1"
          agent={agent}
          connections={[github]}
          initialConnectionId="connection-1"
          triggerLabel="Grant again"
        />
      )
    )
    await act(async () => buttonNamed(container, 'Grant again')!.click())
    await choose('workflow-grant-ends', '1h')

    const variables = await submit()
    await settle(() => !!container.querySelector('[role="alert"]'))

    expect(variables).toMatchObject({ connectionId: 'connection-1', createOnly: true })
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(reason)
    expect(toast.success).not.toHaveBeenCalled()
  })

  test('offers 1 hour, 8 hours, 24 hours, 7 days and a custom date and time', async () => {
    await render()
    const options = Array.from(
      container.querySelector<HTMLSelectElement>('select[id="workflow-grant-ends"]')!.options
    ).map((option) => option.textContent)
    expect(options).toEqual([
      'Until revoked',
      '1 hour',
      '8 hours',
      '24 hours',
      '7 days',
      'Custom date and time',
    ])
  })

  test('sends the end as an ISO time from now', async () => {
    await render()
    await choose('workflow-grant-ends', '8h')
    const before = Date.now()
    const variables = await submit()
    const ends = Date.parse(variables.expiresAt)
    expect(Math.abs(ends - (before + 8 * 3600_000))).toBeLessThan(10_000)
    expect(variables).not.toHaveProperty('policy')
  })

  test('a custom time must be in the future', async () => {
    await render()
    await choose('workflow-grant-ends', 'custom')
    expect(buttonNamed(container, 'Grant access')!.disabled).toBe(true)
    const custom = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        custom,
        '2020-01-01T00:00'
      )
      custom.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.textContent).toContain('Choose a time in the future')
    expect(buttonNamed(container, 'Grant access')!.disabled).toBe(true)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        custom,
        '2099-01-01T00:00'
      )
      custom.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(buttonNamed(container, 'Grant access')!.disabled).toBe(false)
    expect(Date.parse((await submit()).expiresAt)).toBeGreaterThan(Date.now())
  })

  test('a custom time that passes while the dialog is open is refused, not sent as no expiry', async () => {
    await render()
    await choose('workflow-grant-ends', 'custom')
    const custom = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        custom,
        toLocalInputValue(new Date(Date.now() + 120_000))
      )
      custom.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(buttonNamed(container, 'Grant access')!.disabled).toBe(false)
    expect(container.textContent).not.toContain('Choose a time in the future')

    // Ten minutes go by with the dialog left open, then the click.
    const later = Date.now() + 600_000
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later)
    try {
      await act(async () => buttonNamed(container, 'Grant access')!.click())
      await act(async () => {})

      expect(grant).not.toHaveBeenCalled()
      expect(container.querySelector('[role="alert"]')!.textContent).toBe(
        'Choose a time in the future.'
      )
      expect(buttonNamed(container, 'Grant access')!.disabled).toBe(true)

      // A new time ahead of now is granted with that time.
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          custom,
          toLocalInputValue(new Date(later + 3600_000))
        )
        custom.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(buttonNamed(container, 'Grant access')!.disabled).toBe(false)
      expect(Date.parse((await submit()).expiresAt)).toBeGreaterThan(later)
    } finally {
      clock.mockRestore()
    }
  })

  test('access rules are not part of granting: they belong to the Connection', async () => {
    await render()
    expect(buttonNamed(container, 'Access rules')).toBeUndefined()
    expect(container.querySelector('[role="radiogroup"]')).toBeNull()
    expect(container.textContent).not.toContain('Secret guard')
  })
})

describe('granting a Connection again after its access ended', () => {
  let container: HTMLDivElement
  let root: Root
  let grant: jest.Mock

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    grant = jest.fn().mockResolvedValue({ data: {} })
    ;(useMutation as jest.Mock).mockReturnValue([grant, { loading: false }])
    mockWrapEnvironmentKeys.mockResolvedValue(KEYS)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  test("an end-to-end encrypted app is granted again with each environment's key for the Agent", async () => {
    await act(async () =>
      root.render(
        <ExpiredConnections
          workflowId="workflow-1"
          agent={agent}
          expired={[
            {
              connectionId: 'connection-3',
              connectionName: 'orders secrets',
              serviceType: 'phase_app',
              expiredAt: new Date(Date.now() - 3600_000).toISOString(),
            },
          ]}
          grantable={[appSecrets(false)]}
          canGrant
        />
      )
    )
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click()
    )
    await act(async () => buttonNamed(container, 'Grant again')!.click())
    await act(async () => buttonNamed(container, 'Grant access')!.click())
    await settle(() => grant.mock.calls.length > 0)

    expect(mockWrapEnvironmentKeys).toHaveBeenCalledWith(
      'app-1',
      ['env-1', 'env-2'],
      [{ identityKey: 'agent-identity-key' }]
    )
    expect(grant.mock.calls[0][0].variables).toEqual({
      workflowId: 'workflow-1',
      connectionId: 'connection-3',
      createOnly: true,
      environmentKeys: KEYS,
    })
  })
})

describe('changing when a grant ends', () => {
  let container: HTMLDivElement
  let root: Root
  let grant: jest.Mock

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    grant = jest.fn().mockResolvedValue({ data: {} })
    ;(useMutation as jest.Mock).mockReturnValue([grant, { loading: false }])
    ;(useApolloClient as jest.Mock).mockReturnValue({
      refetchQueries: jest.fn().mockResolvedValue([]),
    })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const open = async (expiresAt: string | null) => {
    await act(async () =>
      root.render(
        <EditGrantExpiryDialog
          workflowId="workflow-1"
          grant={{ id: 'grant-1', connection: { id: 'connection-1', name: 'GitHub' }, expiresAt }}
        />
      )
    )
    await act(async () => buttonNamed(container, 'Expiry')!.click())
  }
  const save = async () => {
    await act(async () => buttonNamed(container, 'Save')!.click())
    await settle(() => grant.mock.calls.length > 0)
    return grant.mock.calls[0][0].variables
  }

  test('removing the expiry sends an explicit null, since leaving it out would keep it', async () => {
    await open('2099-01-01T10:00:00Z')
    expect(buttonNamed(container, 'Save')!.disabled).toBe(true)
    await act(async () => {
      const element = container.querySelector<HTMLSelectElement>('select')!
      element.value = 'forever'
      element.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const variables = await save()
    expect(variables).toEqual({
      workflowId: 'workflow-1',
      connectionId: 'connection-1',
      grantId: 'grant-1',
      expiresAt: null,
    })
    expect(Object.prototype.hasOwnProperty.call(variables, 'expiresAt')).toBe(true)
  })

  test('a grant that does not end can be given an end', async () => {
    await open(null)
    expect(container.querySelector<HTMLSelectElement>('select')!.value).toBe('forever')
    expect(buttonNamed(container, 'Save')!.disabled).toBe(true)
    await act(async () => {
      const element = container.querySelector<HTMLSelectElement>('select')!
      element.value = '24h'
      element.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const variables = await save()
    expect(Date.parse(variables.expiresAt)).toBeGreaterThan(Date.now() + 23 * 3600_000)
  })

  test('a custom time that passes while the dialog is open is refused and says why', async () => {
    await open(null)
    await act(async () => {
      const element = container.querySelector<HTMLSelectElement>('select')!
      element.value = 'custom'
      element.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const custom = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        custom,
        toLocalInputValue(new Date(Date.now() + 120_000))
      )
      custom.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(buttonNamed(container, 'Save')!.disabled).toBe(false)

    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000)
    try {
      await act(async () => buttonNamed(container, 'Save')!.click())
      await act(async () => {})

      expect(grant).not.toHaveBeenCalled()
      expect(container.textContent).toContain('Choose a time in the future.')
      expect(buttonNamed(container, 'Save')!.disabled).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  test('starts on the end the grant has', async () => {
    await open('2099-01-01T10:00:00Z')
    expect(container.querySelector<HTMLSelectElement>('select')!.value).toBe('custom')
    expect(
      container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!.value
    ).not.toBe('')
  })
})
