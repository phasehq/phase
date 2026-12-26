import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useApolloClient, useMutation } from '@apollo/client'
import { toast } from 'react-toastify'
import { GrantWorkflowDialog } from '@/components/agents/AgentDialogs'
import { ExpiredConnections } from '@/components/agents/AgentGrantExtras'
import { toLocalInputValue } from '@/utils/agents/accessDuration'
import { buttonNamed, settle } from './customConnectionTestKit'

jest.mock('@/graphql/queries/agents/getAgentDetail.gql', () => ({ GetAgentDetail: 'detail' }))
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

// The dialog's own button, which reads as the button that opens it does.
const submitIn = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('button[type="submit"]')!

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
    await act(async () => submitIn(container).click())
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
    expect(submitIn(container).disabled).toBe(true)
    // A later refresh of the list does not fill it in either.
    await act(async () =>
      root.render(
        <GrantWorkflowDialog workflowId="workflow-1" agent={agent} connections={[github]} />
      )
    )
    expect(submitIn(container).disabled).toBe(true)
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

      await act(async () => submitIn(container).click())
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
          triggerLabel="Add again"
        />
      )
    )
    await act(async () => buttonNamed(container, 'Add again')!.click())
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

  test('a custom time must be in the future, and within 30 days', async () => {
    await render()
    await choose('workflow-grant-ends', 'custom')
    expect(submitIn(container).disabled).toBe(true)
    // A time still to pick is asked for once, quietly: nothing is wrong yet.
    expect(container.textContent!.match(/Choose when access ends/g)).toHaveLength(1)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    const custom = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        custom,
        '2020-01-01T00:00'
      )
      custom.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // A real mistake is said once, in red, by the field it is in.
    const alerts = container.querySelectorAll('[role="alert"]')
    expect(alerts).toHaveLength(1)
    expect(alerts[0].textContent).toBe('Choose a time in the future.')
    expect(alerts[0].className).toContain('text-red-600')
    expect(submitIn(container).disabled).toBe(true)
    // No further away than 30 days: longer access is until revoked.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        custom,
        '2099-01-01T00:00'
      )
      custom.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.textContent).toContain('Choose a time in the next 30 days')
    expect(submitIn(container).disabled).toBe(true)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        custom,
        toLocalInputValue(new Date(Date.now() + 10 * 86400_000))
      )
      custom.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(submitIn(container).disabled).toBe(false)
    expect(Date.parse((await submit()).expiresAt)).toBeGreaterThan(Date.now() + 9 * 86400_000)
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
    expect(submitIn(container).disabled).toBe(false)
    expect(container.textContent).not.toContain('Choose a time in the future')

    // Ten minutes go by with the dialog left open, then the click.
    const later = Date.now() + 600_000
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later)
    try {
      await act(async () => submitIn(container).click())
      await act(async () => {})

      expect(grant).not.toHaveBeenCalled()
      expect(container.querySelector('[role="alert"]')!.textContent).toBe(
        'Choose a time in the future.'
      )
      expect(submitIn(container).disabled).toBe(true)

      // A new time ahead of now is granted with that time.
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          custom,
          toLocalInputValue(new Date(later + 3600_000))
        )
        custom.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(submitIn(container).disabled).toBe(false)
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
    await act(async () => buttonNamed(container, 'Add again')!.click())
    await act(async () => submitIn(container).click())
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
