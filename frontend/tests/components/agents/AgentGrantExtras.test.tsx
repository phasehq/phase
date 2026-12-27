import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useApolloClient, useMutation, useQuery } from '@apollo/client'
import { toast } from 'react-toastify'
import {
  CanvasGrantDialog,
  ExpiredConnections,
  GrantExpiryText,
  GrantManager,
  ManageGrantDialog,
  grantAllowsNote,
  grantExpiryBlocker,
  readExpiredConnections,
  type ManagedGrant,
} from '@/components/agents/AgentGrantExtras'
import { toLocalInputValue } from '@/utils/agents/accessDuration'
import { buttonNamed, settle } from './customConnectionTestKit'

jest.mock('@/components/agents/AgentDialogs', () => ({
  ConfirmAgentAction: ({ title, description, triggerProps, onConfirm }: any) => (
    <div data-confirm={title}>
      <button type="button" aria-label={triggerProps['aria-label']} data-variant="trigger" />
      <p>{description}</p>
      <button type="button" aria-label={`Confirm ${title}`} onClick={() => onConfirm()} />
    </div>
  ),
  GrantWorkflowDialog: ({ agent, connections, initialConnectionId, triggerLabel }: any) => (
    <button
      type="button"
      data-connection={initialConnectionId}
      data-count={connections.length}
      data-agent={agent.identityKey}
    >
      {triggerLabel}
    </button>
  ),
}))
jest.mock('@/graphql/mutations/agents/manageAgents.gql', () => ({
  GrantAgentWorkflowOp: 'grant',
  RemoveAgentWorkflowGrantAllowOp: 'remove-allow',
  RevokeAgentWorkflowGrantOp: 'revoke',
}))
jest.mock('@/graphql/queries/agents/getAgentDetail.gql', () => ({ GetAgentDetail: 'detail' }))
jest.mock('react-toastify', () => ({ toast: { error: jest.fn(), success: jest.fn() } }))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useApolloClient: jest.fn(),
  useMutation: jest.fn(() => [jest.fn(), { loading: false }]),
  useQuery: jest.fn(),
}))
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))
jest.mock('@/components/common/GenericDialog', () =>
  jest.requireActual('./customConnectionTestKit').dialogMock()
)
jest.mock('@/components/agents/AgentSelect', () =>
  jest.requireActual('./customConnectionTestKit').selectMock()
)
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const agent = { identityKey: 'agent-identity-key' }
const expired = [
  {
    connectionId: 'c1',
    connectionName: 'GitHub',
    serviceType: 'http',
    expiredAt: new Date(Date.now() - 2 * 86400_000).toISOString(),
  },
  {
    connectionId: 'c2',
    connectionName: 'Datadog',
    serviceType: 'http',
    expiredAt: new Date(Date.now() - 3600_000).toISOString(),
  },
]

describe('grant expiry on the Agent page', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  test('a grant that ends says when, with the exact time on hover', async () => {
    const at = new Date(Date.now() + 3 * 3600_000 + 60_000).toISOString()
    await act(async () => root.render(<GrantExpiryText expiresAt={at} />))
    const time = container.querySelector('time')!
    expect(time.textContent).toBe('Ends in 3 hours')
    expect(time.title).toBe(new Date(at).toLocaleString())
  })

  test('a grant that does not end says nothing', async () => {
    await act(async () => root.render(<GrantExpiryText expiresAt={null} />))
    expect(container.textContent).toBe('')
  })

  test('reads expired Connections and ignores what is not one', () => {
    expect(readExpiredConnections([...expired, { connectionId: 1 }, null, 'x'])).toHaveLength(2)
    expect(readExpiredConnections(undefined)).toEqual([])
  })

  test('ended access is a quiet collapsed line, with a way to grant again when it can be', async () => {
    await act(async () =>
      root.render(
        <ExpiredConnections
          workflowId="workflow-1"
          agent={agent}
          expired={readExpiredConnections(expired)}
          grantable={[
            { id: 'c1', name: 'GitHub', serviceType: 'http', app: null, environments: [] },
          ]}
          canGrant
        />
      )
    )
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(toggle.textContent).toBe('Access ended: GitHub, Datadog')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('li')).toBeNull()

    await act(async () => toggle.click())
    const rows = container.querySelectorAll('li')
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toContain('Ended 2 days ago')
    expect(rows[0].querySelector('button')!.textContent).toBe('Add again')
    expect(rows[0].querySelector('button')!.dataset.connection).toBe('c1')
    // Granted again for the same Agent
    expect(rows[0].querySelector('button')!.dataset.agent).toBe('agent-identity-key')
    // Datadog is no longer active, so there is nothing to grant.
    expect(rows[1].querySelector('button')).toBeNull()
  })

  test('without permission there is nothing to grant again', async () => {
    await act(async () =>
      root.render(
        <ExpiredConnections
          workflowId="workflow-1"
          agent={agent}
          expired={readExpiredConnections(expired)}
          grantable={[
            { id: 'c1', name: 'GitHub', serviceType: 'http', app: null, environments: [] },
          ]}
          canGrant={false}
        />
      )
    )
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click()
    )
    expect(container.querySelector('li button')).toBeNull()
  })

  test('nothing ended, nothing shown', async () => {
    await act(async () =>
      root.render(
        <ExpiredConnections workflowId="w" agent={agent} expired={[]} grantable={[]} canGrant />
      )
    )
    expect(container.textContent).toBe('')
  })
})

const workflow = { id: 'workflow-1', name: 'Default' }
const soon = () => new Date(Date.now() + 3 * 3600_000 + 60_000).toISOString()
const managed = (extra: Partial<ManagedGrant> = {}): ManagedGrant => ({
  id: 'grant-1',
  expiresAt: null,
  temporaryAllows: [],
  connection: {
    id: 'connection-1',
    name: 'GitHub',
    serviceType: 'http',
    state: 'active',
    authentication: null,
  },
  ...extra,
})

describe('managing one grant', () => {
  let container: HTMLDivElement
  let root: Root
  let save: jest.Mock
  let revoke: jest.Mock
  let remove: jest.Mock
  let refetchQueries: jest.Mock
  let onClose: jest.Mock
  let onDone: jest.Mock

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    save = jest.fn().mockResolvedValue({ data: {} })
    revoke = jest.fn().mockResolvedValue({ data: {} })
    remove = jest.fn().mockResolvedValue({ data: {} })
    refetchQueries = jest.fn().mockResolvedValue([])
    onClose = jest.fn()
    onDone = jest.fn()
    ;(useMutation as jest.Mock).mockImplementation((document) => [
      document === 'grant' ? save : document === 'revoke' ? revoke : remove,
      { loading: false },
    ])
    ;(useApolloClient as jest.Mock).mockReturnValue({ refetchQueries })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const open = async (
    grant: ManagedGrant,
    { canUpdate = true, expiryBlocker = '' }: { canUpdate?: boolean; expiryBlocker?: string } = {}
  ) =>
    act(async () =>
      root.render(
        <GrantManager
          workflow={workflow}
          grant={grant}
          canUpdate={canUpdate}
          expiryBlocker={expiryBlocker}
          onDone={onDone}
          onClose={onClose}
        />
      )
    )
  const choose = async (value: string) =>
    act(async () => {
      const element = container.querySelector<HTMLSelectElement>('select')!
      element.value = value
      element.dispatchEvent(new Event('change', { bubbles: true }))
    })
  const pickTime = async (at: Date) => {
    const custom = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        custom,
        toLocalInputValue(at)
      )
      custom.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const saved = async () => {
    await act(async () => buttonNamed(container, 'Save')!.click())
    await settle(() => save.mock.calls.length > 0)
    return save.mock.calls[0][0].variables
  }
  const section = (name: string) => container.querySelector<HTMLElement>(`[aria-label="${name}"]`)

  test('says which Workflow and Connection it is about', async () => {
    await open(
      managed({
        connection: {
          ...managed().connection,
          serviceType: 'aws',
          authentication: { name: 'AWS staging keys', provider: { name: 'AWS' } },
        },
      })
    )

    expect(container.textContent).toContain('GitHub')
    expect(container.textContent).toContain('Default Workflow')
    expect(container.textContent).toContain('AWS staging keys · AWS')
    expect(container.textContent).toContain('Active')
  })

  describe('when access ends', () => {
    test('starts on the end the grant has, with nothing to save', async () => {
      await open(managed({ expiresAt: soon() }))

      expect(container.querySelector<HTMLSelectElement>('select')!.value).toBe('custom')
      expect(
        container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!.value
      ).not.toBe('')
      // Under the picker, the end reads as the row and the canvas say it, beside the time.
      expect(section('Access ends')!.textContent).toMatch(/Access ends in 3 hours \(.*\d{4}.*\)\./)
      expect(buttonNamed(container, 'Save')!.disabled).toBe(true)
    })

    test('a standard choice says how long from now, and when', async () => {
      await open(managed())
      await choose('7d')

      expect(section('Access ends')!.textContent).toMatch(/Access ends in 7 days \(.*\d{4}.*\)\./)
    })

    test('removing the end sends an explicit null, names the grant, and closes', async () => {
      await open(managed({ expiresAt: soon() }))
      await choose('forever')

      const variables = await saved()
      expect(variables).toEqual({
        workflowId: 'workflow-1',
        connectionId: 'connection-1',
        grantId: 'grant-1',
        expiresAt: null,
      })
      // Leaving the argument out would keep the end.
      expect(Object.prototype.hasOwnProperty.call(variables, 'expiresAt')).toBe(true)
      expect(save.mock.calls[0][0].refetchQueries).toEqual(['GetAgentDetail'])
      expect(toast.success).toHaveBeenCalledWith('Access now lasts until revoked')
      expect(onDone).toHaveBeenCalled()
      expect(onClose).toHaveBeenCalled()
    })

    test('a grant that does not end can be given an end', async () => {
      await open(managed())
      expect(container.querySelector<HTMLSelectElement>('select')!.value).toBe('forever')
      expect(buttonNamed(container, 'Save')!.disabled).toBe(true)
      await choose('24h')

      const variables = await saved()
      expect(Date.parse(variables.expiresAt)).toBeGreaterThan(Date.now() + 23 * 3600_000)
    })

    test('a custom end is held to the next 30 days', async () => {
      await open(managed())
      await choose('custom')
      const custom = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!
      expect(Date.parse(custom.max)).toBeLessThanOrEqual(Date.now() + 30 * 86400_000)

      // Nothing is wrong until a time is picked.
      expect(container.textContent).toContain('Choose when access ends, in the next 30 days.')
      expect(container.querySelector('[role="alert"]')).toBeNull()

      await pickTime(new Date(Date.now() + 31 * 86400_000))
      const alert = container.querySelector('[role="alert"]')!
      expect(alert.textContent).toBe(
        'Choose a time in the next 30 days, or until revoked for longer.'
      )
      expect(alert.className).toContain('text-red-600')
      expect(buttonNamed(container, 'Save')!.disabled).toBe(true)

      await pickTime(new Date(Date.now() + 29 * 86400_000))
      expect(container.querySelector('[role="alert"]')).toBeNull()
      expect(buttonNamed(container, 'Save')!.disabled).toBe(false)
    })

    test('an end set further away before the limit must be brought within it', async () => {
      await open(managed({ expiresAt: '2099-01-01T10:00:00Z' }))

      expect(container.textContent).toContain('Choose a time in the next 30 days')
      expect(buttonNamed(container, 'Save')!.disabled).toBe(true)
      await choose('7d')
      expect(buttonNamed(container, 'Save')!.disabled).toBe(false)
    })

    test('a custom time that passes while the dialog is open is refused and says why', async () => {
      await open(managed())
      await choose('custom')
      await pickTime(new Date(Date.now() + 120_000))
      expect(buttonNamed(container, 'Save')!.disabled).toBe(false)

      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000)
      try {
        await act(async () => buttonNamed(container, 'Save')!.click())
        await act(async () => {})

        expect(save).not.toHaveBeenCalled()
        expect(container.textContent).toContain('Choose a time in the future.')
        expect(buttonNamed(container, 'Save')!.disabled).toBe(true)
      } finally {
        clock.mockRestore()
      }
    })

    test('a grant removed meanwhile is refused with the reason, and the Workflow is loaded again', async () => {
      const reason = 'This access has ended. Reload to see the current state.'
      save.mockRejectedValue(new Error(reason))
      await open(managed({ expiresAt: soon() }))
      await choose('forever')

      await saved()
      await settle(() => refetchQueries.mock.calls.length > 0)

      expect(container.querySelector('[role="alert"]')!.textContent).toBe(reason)
      expect(refetchQueries).toHaveBeenCalledWith({ include: ['GetAgentDetail'] })
      expect(toast.success).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    })

    test('where the member may not change it, the end is shown with the reason', async () => {
      const reason = 'Changing when access ends needs permission to read Integration Credentials.'
      await open(managed({ expiresAt: soon() }), { expiryBlocker: reason })

      expect(container.querySelector('select')).toBeNull()
      expect(buttonNamed(container, 'Save')).toBeUndefined()
      expect(section('Access ends')!.textContent).toMatch(/In 3 hours \(.*\d{4}.*\)/)
      expect(section('Access ends')!.textContent).toContain(reason)
      // Revoking is still theirs to do.
      expect(buttonNamed(container, 'Revoke')).toBeDefined()
    })
  })

  describe('revoking', () => {
    test('takes a second click, and Cancel backs out', async () => {
      await open(managed())

      await act(async () => buttonNamed(container, 'Revoke')!.click())
      expect(revoke).not.toHaveBeenCalled()
      expect(section('Revoke access')!.textContent).toContain(
        'Default loses access to GitHub straight away.'
      )

      await act(async () => buttonNamed(container, 'Cancel')!.click())
      expect(buttonNamed(container, 'Confirm revoke')).toBeUndefined()
      expect(buttonNamed(container, 'Revoke')).toBeDefined()
    })

    test('revokes the grant on screen, then closes', async () => {
      await open(managed())
      await act(async () => buttonNamed(container, 'Revoke')!.click())
      await act(async () => buttonNamed(container, 'Confirm revoke')!.click())
      await settle(() => onClose.mock.calls.length > 0)

      expect(revoke).toHaveBeenCalledWith({
        variables: { grantId: 'grant-1' },
        refetchQueries: ['GetAgentDetail'],
        awaitRefetchQueries: true,
      })
      expect(toast.success).toHaveBeenCalledWith('Access revoked')
      expect(onDone).toHaveBeenCalled()
    })

    test('a refusal is shown and the dialog stays open', async () => {
      revoke.mockRejectedValue(new Error('Workflow grant not found'))
      await open(managed())
      await act(async () => buttonNamed(container, 'Revoke')!.click())
      await act(async () => buttonNamed(container, 'Confirm revoke')!.click())
      await settle(() => refetchQueries.mock.calls.length > 0)

      expect(container.querySelector('[role="alert"]')!.textContent).toBe(
        'Workflow grant not found'
      )
      expect(onClose).not.toHaveBeenCalled()
    })

    test('is not offered without permission to update the Workflow', async () => {
      await open(managed(), {
        canUpdate: false,
        expiryBlocker: 'Changing when access ends needs permission to update Workflows.',
      })

      expect(section('Revoke access')).toBeNull()
      expect(container.querySelectorAll('button')).toHaveLength(0)
    })
  })

  describe('temporary allows', () => {
    test('a grant with none shows no section, and neither does one whose allows have all ended', async () => {
      await open(managed())
      expect(section('Temporary allows')).toBeNull()

      const ended = managed({
        temporaryAllows: [
          { id: 'a', class: 'read', expiresAt: new Date(Date.now() - 1000).toISOString() },
        ],
      })
      await open(ended)
      expect(section('Temporary allows')).toBeNull()
      expect(grantAllowsNote(ended)).toBe('')
    })

    test('lists each allow in words with when it ends, hiding the ended ones', async () => {
      const past = new Date(Date.now() - 3600_000).toISOString()
      const grant = managed({
        temporaryAllows: [
          { id: 'a', match: { methods: ['DELETE'], path: '/repos/acme/x' }, expiresAt: soon() },
          { id: 'b', class: 'delete', expiresAt: soon() },
          { id: 'c', class: 'read', expiresAt: past },
        ],
      })
      await open(grant)

      const list = section('Temporary allows')!
      expect(list.textContent).toContain('DELETE /repos/acme/x')
      expect(list.textContent).toContain('Delete calls')
      expect(list.textContent).toContain('ends in 3 hours')
      expect(list.textContent).not.toContain('Read calls')
      expect(list.querySelectorAll('[data-confirm]')).toHaveLength(2)
      // The row says how many are in force.
      expect(grantAllowsNote(grant)).toBe('2 temporary allows')
    })

    test('each allow can be removed early, after a confirmation', async () => {
      await open(
        managed({
          temporaryAllows: [
            {
              id: 'allow-1',
              match: { methods: ['DELETE'], path: '/repos/acme/x' },
              expiresAt: soon(),
            },
          ],
        })
      )
      expect(
        container.querySelector(
          'button[aria-label="Remove temporary allow for DELETE /repos/acme/x"]'
        )
      ).not.toBeNull()
      expect(remove).not.toHaveBeenCalled()

      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Confirm Remove temporary allow"]')!
          .click()
      )
      expect(remove).toHaveBeenCalledWith({
        variables: { grantId: 'grant-1', allowId: 'allow-1' },
        refetchQueries: ['GetAgentDetail'],
        awaitRefetchQueries: true,
      })
      // The dialog stays open: there may be more to do.
      expect(onClose).not.toHaveBeenCalled()
    })

    test('without permission to update the Workflow the allows are listed but cannot be removed', async () => {
      const grant = managed({
        temporaryAllows: [{ id: 'allow-1', class: 'read', expiresAt: soon() }],
      })
      await open(grant, { canUpdate: false, expiryBlocker: 'No.' })

      expect(container.textContent).toContain('Read calls')
      expect(container.querySelector('[data-confirm]')).toBeNull()
      expect(grantAllowsNote(grant)).toBe('1 temporary allow')
    })
  })
})

describe('who may change when a grant ends', () => {
  const all = { canUpdateWorkflow: true, canReadCredentials: true }
  const app = { id: 'app-1', name: 'orders' }
  const appGrant = (extra: Partial<ManagedGrant> = {}) =>
    managed({ connection: { ...managed().connection, serviceType: 'phase_app' }, app, ...extra })

  test('a member who could have given the grant may', () => {
    expect(grantExpiryBlocker(managed(), all)).toBe('')
    expect(grantExpiryBlocker(appGrant({ hiddenEnvironmentCount: 0 }), all)).toBe('')
    // A custom Connection lends no Integration Credential.
    expect(grantExpiryBlocker(managed(), { ...all, canReadCredentials: false })).toBe('')
  })

  test('each reason they may not is named', () => {
    const packaged = managed({ connection: { ...managed().connection, serviceType: 'aws' } })
    expect(grantExpiryBlocker(packaged, { ...all, canReadCredentials: false })).toMatch(
      /read Integration Credentials/
    )
    expect(grantExpiryBlocker(managed(), { ...all, canUpdateWorkflow: false })).toMatch(
      /update Workflows/
    )
    expect(
      grantExpiryBlocker(
        managed({ connection: { ...managed().connection, state: 'pending' } }),
        all
      )
    ).toMatch(/not active/)
    for (const hidden of [{ hiddenEnvironmentCount: 1 }, { app: null, appRestricted: true }])
      expect(grantExpiryBlocker(appGrant(hidden), all)).toMatch(/cannot access/)
  })
})

describe('the Manage button of a grant row', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    ;(useMutation as jest.Mock).mockReturnValue([jest.fn(), { loading: false }])
    ;(useApolloClient as jest.Mock).mockReturnValue({ refetchQueries: jest.fn() })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  test('opens one dialog for the end, the temporary allows and revoking', async () => {
    await act(async () =>
      root.render(
        <ManageGrantDialog workflow={workflow} grant={managed()} canUpdate expiryBlocker="" />
      )
    )

    const trigger = container.querySelector('button[aria-label="Open Manage access to GitHub"]')!
    expect(trigger.textContent).toBe('Manage')
    expect(container.querySelector('[aria-label="Access ends"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Revoke access"]')).not.toBeNull()
  })

  test('reads Details for a member who can only look', async () => {
    await act(async () =>
      root.render(
        <ManageGrantDialog
          workflow={workflow}
          grant={managed()}
          canUpdate={false}
          expiryBlocker="Changing when access ends needs permission to update Workflows."
        />
      )
    )

    expect(container.querySelector('button[aria-label="Open Access to GitHub"]')!.textContent).toBe(
      'Details'
    )
    expect(container.querySelector('[aria-label="Revoke access"]')).toBeNull()
  })
})

describe('a connector on the canvas opening its grant', () => {
  let container: HTMLDivElement
  let root: Root
  let onDone: jest.Mock

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    onDone = jest.fn()
    ;(useMutation as jest.Mock).mockReturnValue([
      jest.fn().mockResolvedValue({ data: {} }),
      { loading: false },
    ])
    ;(useApolloClient as jest.Mock).mockReturnValue({ refetchQueries: jest.fn() })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const render = async (canReadCredentials = true) =>
    act(async () =>
      root.render(
        <CanvasGrantDialog
          organisationId="org-1"
          agentId="agent-1"
          workflow={workflow}
          connection={{ id: 'connection-1', name: 'GitHub' }}
          canReadCredentials={canReadCredentials}
          workflowsHref="/acme/agents/agent-1/workflows"
          onDone={onDone}
        />
      )
    )
  const detail = (grants: ManagedGrant[]) => ({
    data: {
      agentWorkflows: [
        { id: 'other', grants: [] },
        { id: 'workflow-1', grants },
      ],
    },
    loading: false,
  })

  test("reads the grant from the Agent's detail and manages it", async () => {
    ;(useQuery as jest.Mock).mockReturnValue(
      detail([
        managed({ id: 'grant-9', connection: { ...managed().connection, id: 'other' } }),
        managed({ expiresAt: soon() }),
      ])
    )
    await render()

    expect((useQuery as jest.Mock).mock.calls[0]).toEqual([
      'detail',
      {
        variables: { organisationId: 'org-1', agentId: 'agent-1', includeRequests: false },
        fetchPolicy: 'cache-and-network',
      },
    ])
    expect(container.querySelector<HTMLSelectElement>('select')!.value).toBe('custom')
    expect(buttonNamed(container, 'Revoke')).toBeDefined()
    expect(container.querySelector('a')!.getAttribute('href')).toBe(
      '/acme/agents/agent-1/workflows'
    )
  })

  test('waits while the grant loads', async () => {
    ;(useQuery as jest.Mock).mockReturnValue({ data: undefined, loading: true })
    await render()

    expect(container.querySelector('[role="status"]')).not.toBeNull()
    expect(buttonNamed(container, 'Revoke')).toBeUndefined()
  })

  test('says so when the access is gone by the time it is opened', async () => {
    ;(useQuery as jest.Mock).mockReturnValue(detail([]))
    await render()

    expect(container.textContent).toContain('Default no longer has access to GitHub.')
    expect(buttonNamed(container, 'Revoke')).toBeUndefined()
  })

  test('a packaged grant keeps its end for a member who cannot read credentials', async () => {
    ;(useQuery as jest.Mock).mockReturnValue(
      detail([managed({ connection: { ...managed().connection, serviceType: 'aws' } })])
    )
    await render(false)

    expect(container.querySelector('select')).toBeNull()
    expect(container.textContent).toContain('read Integration Credentials')
    expect(buttonNamed(container, 'Revoke')).toBeDefined()
  })
})
