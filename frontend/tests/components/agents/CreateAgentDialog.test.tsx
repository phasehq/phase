import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useApolloClient, useMutation, useQuery } from '@apollo/client'
import { CreateAgentDialog } from '@/components/agents/AgentDialogs'
import { CreateAgentOp, MintAgentTokenOp } from '@/graphql/mutations/agents/manageAgents.gql'
import { generateAgentName } from '@/utils/agents/names'
import { GetOrganisationPlan } from '@/graphql/queries/organisation/getOrganisationPlan.gql'
import * as appConfig from '@/utils/appConfig'
import { toast } from 'react-toastify'

// The key of a new Agent and its copies, made in the browser. Tested with the hook itself.
const AGENT_KEYS = {
  identityKey: 'ab'.repeat(32),
  handlers: [
    { memberId: 'member-me', wrappedKeyring: 'ph:v1:mine' },
    { memberId: 'member-admin', wrappedKeyring: 'ph:v1:theirs' },
  ],
}
const mockNewAgentKeys = jest.fn()
jest.mock('@/hooks/useAgentKeys', () => ({
  useNewAgentKeys: () => mockNewAgentKeys,
  useAgentEnvironmentKeys: () => ({ wrapping: false }),
}))

jest.mock('@/graphql/mutations/agents/manageAgents.gql', () => ({
  CreateAgentOp: Symbol('CreateAgentOp'),
  MintAgentTokenOp: Symbol('MintAgentTokenOp'),
}))

jest.mock('@/graphql/mutations/agents/manageAgentAssets.gql', () => ({}))

jest.mock('@/graphql/queries/organisation/getOrganisationPlan.gql', () => ({
  GetOrganisationPlan: Symbol('GetOrganisationPlan'),
}))

jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof import('react')>('react')
    .createContext({ activeOrganisation: undefined }),
}))

jest.mock('@/components/settings/organisation/UpsellDialog', () => ({
  UpsellDialog: ({ buttonLabel }: { buttonLabel?: React.ReactNode }) => (
    <button type="button" data-testid="upsell">
      {buttonLabel}
    </button>
  ),
}))

jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useApolloClient: jest.fn(),
  useMutation: jest.fn(),
  useQuery: jest.fn(),
}))

jest.mock('@/utils/agents/names', () => ({
  generateAgentName: jest.fn(() => 'amber-cobalt-forest'),
}))

jest.mock('react-toastify', () => ({
  toast: {
    error: jest.fn(),
    success: jest.fn(),
  },
}))

jest.mock('@/components/common/GenericDialog', () => {
  const ReactModule = jest.requireActual<typeof React>('react')

  return {
    __esModule: true,
    default: ReactModule.forwardRef(function MockGenericDialog(
      {
        children,
        title,
        dialogTitle,
        buttonContent,
        onClose,
        dismissible = true,
      }: {
        children: React.ReactNode
        title: string
        dialogTitle?: React.ReactNode
        buttonContent?: React.ReactNode
        onClose?: () => void
        dismissible?: boolean
      },
      ref: React.ForwardedRef<{ closeModal: () => void }>
    ) {
      ReactModule.useImperativeHandle(ref, () => ({ closeModal: jest.fn() }))
      return (
        <div data-testid="dialog" data-dismissible={String(dismissible)}>
          {buttonContent ? <button type="button">{buttonContent}</button> : null}
          {dialogTitle || <h2>{title}</h2>}
          <button type="button" aria-label="Close dialog" onClick={onClose}>
            Close
          </button>
          {children}
        </div>
      )
    }),
  }
})
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('CreateAgentDialog', () => {
  let container: HTMLDivElement
  let root: Root
  let createAgent: jest.Mock
  let mintInitialToken: jest.Mock
  let refetchQueries: jest.Mock

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    createAgent = jest.fn().mockResolvedValue({
      data: {
        createAgent: {
          agent: { id: 'agent-1', name: 'release-assistant' },
          defaultWorkflow: { id: 'workflow-1', name: 'Default' },
        },
      },
    })
    mintInitialToken = jest.fn().mockResolvedValue({
      data: { mintAgentToken: { minted: { fullToken: 'pss_agent:test' } } },
    })
    mockNewAgentKeys.mockResolvedValue(AGENT_KEYS)
    ;(useMutation as jest.Mock).mockImplementation((document) => {
      if (document === CreateAgentOp) return [createAgent, { loading: false }]
      if (document === MintAgentTokenOp)
        return [mintInitialToken, { loading: false, reset: jest.fn() }]
      throw new Error('Unexpected mutation in CreateAgentDialog test')
    })
    ;(useQuery as jest.Mock).mockReturnValue({ data: undefined, loading: false })
    refetchQueries = jest.fn().mockResolvedValue(undefined)
    ;(useApolloClient as jest.Mock).mockReturnValue({ refetchQueries })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  test('prefills an editable name and keeps ownership and workflow setup hidden', async () => {
    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })

    const form = container.querySelector('form')!
    expect(form.textContent).toContain('Harness')
    expect(form.textContent).toContain('Name')
    expect(form.textContent).not.toContain('Team')
    expect(form.textContent).not.toContain('First workflow')
    expect(form.querySelector<HTMLInputElement>('#agent-name')?.value).toBe('amber-cobalt-forest')
    expect(form.querySelector('#agent-team')).toBeNull()
    expect(form.querySelector('#workflow-name')).toBeNull()
    expect(
      form.querySelector<HTMLButtonElement>('button[type="submit"]')?.textContent?.trim()
    ).toBe('Create')
    // Only the plan is queried, to check the Agent limit.
    expect(
      (useQuery as jest.Mock).mock.calls.every(([document]) => document === GetOrganisationPlan)
    ).toBe(true)
  })

  test('preserves an unfinished draft when dismissed', async () => {
    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })

    const name = container.querySelector<HTMLInputElement>('#agent-name')!
    const setValue = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )!.set!
    await act(async () => {
      setValue.call(name, 'my-agent-draft')
      name.dispatchEvent(new Event('input', { bubbles: true }))
      container.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click()
    })

    expect(container.querySelector<HTMLInputElement>('#agent-name')?.value).toBe('my-agent-draft')
    expect(generateAgentName).toHaveBeenCalledTimes(1)
  })

  test('creates an organisation-owned Agent with the edited name and Default workflow', async () => {
    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })

    const name = container.querySelector<HTMLInputElement>('#agent-name')!
    const setValue = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )!.set!
    await act(async () => {
      setValue.call(name, 'release-assistant')
      name.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const claudeCode = Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (option) => option.textContent?.includes('Claude Code')
    )!
    await act(async () => claudeCode.click())

    expect(container.querySelector('[aria-label="Claude Code harness"]')).not.toBeNull()

    const submit = container.querySelector<HTMLButtonElement>('form button[type="submit"]')!
    await act(async () => {
      submit.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(generateAgentName).toHaveBeenCalledTimes(1)
    // The Agent's key is made here: the server gets its public key and the members' copies
    expect(mockNewAgentKeys).toHaveBeenCalledWith('org-1')
    expect(createAgent).toHaveBeenCalledWith({
      variables: {
        organisationId: 'org-1',
        name: 'release-assistant',
        defaultWorkflowName: 'Default',
        harnessType: 'claude_code',
        ...AGENT_KEYS,
      },
    })
    // The CLI's login is approved in the browser as this Agent: no token is made or shown
    expect(mintInitialToken).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Set up release-assistant')
    expect(container.textContent).toContain('Initial setup')
    expect(container.textContent).not.toMatch(/pss_agent|Agent token|shown only once|never expires/)
    expect(container.textContent).not.toContain('phase auth --mode token')
    expect(container.textContent).toContain('Open it, choose release-assistant and approve.')
    expect(container.textContent).toContain('Install the Phase skill for Claude Code')
    expect(container.textContent).toContain(
      "To paste a token instead, generate one from the Agent's Tokens tab."
    )
    const codes = Array.from(container.querySelectorAll('code')).map((item) => item.textContent)
    expect(codes).toEqual([
      'phase auth --token-type agent --token-lifetime 30d',
      'phase ai enable --harness claude-code',
    ])
    expect(
      Array.from(container.querySelectorAll('ol > li')).map((item) => item.textContent?.slice(0, 2))
    ).toEqual(['1.', '2.', '3.'])

    // The inventory refresh waits until the steps are dismissed: refetching earlier swaps
    // the page out of its empty state and unmounts the dialog with them still unread.
    expect(refetchQueries).not.toHaveBeenCalled()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click()
    })
    expect(refetchQueries).toHaveBeenCalledTimes(1)
    expect(refetchQueries).toHaveBeenCalledWith({
      include: ['GetAgents', 'GetAgentMesh', 'GetOrganisationPlan'],
    })
    expect(container.querySelector('form')).not.toBeNull()
  })

  const chooseHarnessAndSubmit = async () => {
    const claudeCode = Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (option) => option.textContent?.includes('Claude Code')
    )!
    await act(async () => claudeCode.click())
    await act(async () => {
      container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  test('makes no Agent when its key cannot be made, and says why', async () => {
    mockNewAgentKeys.mockRejectedValue(new Error('Unlock your keyring to continue.'))
    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })

    await chooseHarnessAndSubmit()

    expect(createAgent).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('Unlock your keyring to continue.')
    expect(container.textContent).not.toContain('Initial setup')
    // The form can be sent again
    expect(container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.disabled).toBe(
      false
    )
  })

  test('cannot be sent twice while the key is being made', async () => {
    let made!: (keys: typeof AGENT_KEYS) => void
    mockNewAgentKeys.mockReturnValue(new Promise((resolve) => (made = resolve)))
    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })

    await chooseHarnessAndSubmit()

    expect(container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.disabled).toBe(
      true
    )
    expect(createAgent).not.toHaveBeenCalled()
    await act(async () => {
      made(AGENT_KEYS)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(createAgent).toHaveBeenCalledTimes(1)
  })

  test('does not refresh the inventory when a draft is dismissed before creation', async () => {
    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click()
    })
    expect(refetchQueries).not.toHaveBeenCalled()
  })

  test('offers an upgrade instead of the form once the plan limit is reached', async () => {
    ;(useQuery as jest.Mock).mockReturnValue({
      data: { organisationPlan: { maxAgents: 3, agentCount: 3 } },
      loading: false,
    })

    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })

    expect(container.querySelector('form')).toBeNull()
    expect(container.querySelector('[data-testid="upsell"]')?.textContent).toContain('Create Agent')
  })

  test('where no upgrade is offered, the limit shows nothing, nor does an unknown plan', async () => {
    for (const data of [{ organisationPlan: { maxAgents: 3, agentCount: 3 } }, undefined]) {
      ;(useQuery as jest.Mock).mockReturnValue({ data, loading: !data })
      await act(async () => {
        root.render(
          <CreateAgentDialog key={String(!!data)} organisationId="org-1" upsell={false}>
            {(open) => (
              <button type="button" onClick={open}>
                New Agent
              </button>
            )}
          </CreateAgentDialog>
        )
      })
      expect(container.innerHTML).toBe('')
    }
  })

  test('shows the form below the limit and when the plan has none', async () => {
    for (const organisationPlan of [
      { maxAgents: 3, agentCount: 2 },
      { maxAgents: null, agentCount: 40 },
    ]) {
      ;(useQuery as jest.Mock).mockReturnValue({ data: { organisationPlan }, loading: false })
      await act(async () => {
        root.render(
          <CreateAgentDialog key={String(organisationPlan.maxAgents)} organisationId="org-1" />
        )
      })
      expect(container.querySelector('form')).not.toBeNull()
      expect(container.querySelector('[data-testid="upsell"]')).toBeNull()
    }
  })

  test('explains a license with no free seat instead of offering an upgrade', async () => {
    ;(useQuery as jest.Mock).mockReturnValue({
      data: {
        organisationPlan: { maxAgents: null, agentCount: 2, seatLimit: 4, seatsUsed: { total: 4 } },
      },
      loading: false,
    })

    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })

    expect(container.querySelector('form')).toBeNull()
    expect(container.querySelector('[data-testid="upsell"]')).toBeNull()
    expect(container.textContent).toContain('No free seat for an Agent')
    expect(container.textContent).toContain(
      'All 4 seats of your license are in use. Each Agent takes a seat, like a member.'
    )
  })

  test('where no upgrade is offered, can say why no Agent can be added', async () => {
    for (const [organisationPlan, reason] of [
      [{ name: 'Free', maxAgents: 3, agentCount: 3 }, 'The Free plan is limited to 3 Agents.'],
      [
        { name: 'Enterprise', maxAgents: null, seatLimit: 4, seatsUsed: { total: 5 } },
        "All seats of this organisation's license are in use, and each Agent takes one.",
      ],
    ] as const) {
      ;(useQuery as jest.Mock).mockReturnValue({ data: { organisationPlan }, loading: false })
      await act(async () => {
        root.render(
          <CreateAgentDialog key={reason} organisationId="org-1" upsell={false} limitNotice>
            {(open) => (
              <button type="button" onClick={open}>
                Create Agent
              </button>
            )}
          </CreateAgentDialog>
        )
      })
      expect(container.textContent).toBe(reason)
    }
  })

  test('says that an Agent takes a seat on Pro and Enterprise', async () => {
    const cloud = jest.spyOn(appConfig, 'isCloudHosted')
    for (const [organisationPlan, onCloud, note] of [
      [{ maxAgents: 3, agentCount: 1 }, true, null],
      [
        { maxAgents: null, seatLimit: 10, seatsUsed: { total: 4 } },
        false,
        'Each Agent takes a seat, like a member: 4 of 10 seats are in use.',
      ],
      [
        { maxAgents: null, seatLimit: null, seatsUsed: { total: 4 } },
        true,
        'Each Agent takes a seat, billed like a member.',
      ],
      [{ maxAgents: null, seatLimit: null, seatsUsed: { total: 4 } }, false, null],
    ] as const) {
      cloud.mockReturnValue(onCloud)
      ;(useQuery as jest.Mock).mockReturnValue({ data: { organisationPlan }, loading: false })
      await act(async () => {
        root.render(<CreateAgentDialog key={`${note}-${onCloud}`} organisationId="org-1" />)
      })
      const form = container.querySelector('form')!
      expect(form).not.toBeNull()
      if (note) expect(form.textContent).toContain(note)
      else expect(form.textContent).not.toContain('takes a seat')
    }
    cloud.mockRestore()
  })

  test("highlights that a member's first Agent is billed, only where it is", async () => {
    const cloud = jest.spyOn(appConfig, 'isCloudHosted')
    const pro = { maxAgents: null, seatLimit: null, seatsUsed: { total: 4 } }
    const license = { maxAgents: null, seatLimit: 10, seatsUsed: { total: 4 } }
    const free = { maxAgents: 3, agentCount: 0 }
    const billed =
      'Note: Agents are billed like members. Creating this Agent adds a seat to your subscription.'
    const seats = 'Each Agent takes a seat, like a member: 4 of 10 seats are in use.'
    for (const [name, plan, viewerHasCreatedAgent, onCloud, note] of [
      ['cloud, first', pro, false, true, billed],
      ['cloud, second', pro, true, true, 'Each Agent takes a seat, billed like a member.'],
      ['cloud, free', free, false, true, null],
      ['self-hosted license, first', license, false, false, seats],
      ['self-hosted, no license, first', pro, false, false, null],
    ] as const) {
      cloud.mockReturnValue(onCloud)
      ;(useQuery as jest.Mock).mockReturnValue({
        data: { organisationPlan: { ...plan, viewerHasCreatedAgent } },
        loading: false,
      })
      await act(async () => {
        root.render(<CreateAgentDialog key={name} organisationId="org-1" />)
      })
      const form = container.querySelector('form')!
      if (note) expect(form.textContent).toContain(note)
      else expect(form.textContent).not.toContain('seat')
      if (note !== billed) expect(form.textContent).not.toContain('Note:')
    }
    cloud.mockRestore()
  })

  test('keeps the setup steps on screen when the new Agent used the last slot', async () => {
    ;(useQuery as jest.Mock).mockReturnValue({
      data: { organisationPlan: { maxAgents: 3, agentCount: 2 } },
      loading: false,
    })
    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })
    const claudeCode = Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (option) => option.textContent?.includes('Claude Code')
    )!
    await act(async () => claudeCode.click())
    await act(async () => {
      container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    ;(useQuery as jest.Mock).mockReturnValue({
      data: { organisationPlan: { maxAgents: 3, agentCount: 3 } },
      loading: false,
    })
    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })

    expect(container.textContent).toContain('phase auth --token-type agent --token-lifetime 30d')
    expect(container.querySelector('[data-testid="upsell"]')).toBeNull()
  })

  test('nothing has to be copied before going on to the Agent', async () => {
    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })
    const claudeCode = Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (option) => option.textContent?.includes('Claude Code')
    )!
    await act(async () => claudeCode.click())
    await act(async () => {
      container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'Continue to Agent'
      )!.disabled
    ).toBe(false)
    expect(
      container.querySelector<HTMLElement>('[data-testid="dialog"]')!.dataset.dismissible
    ).toBe('true')
  })

  describe('opened from another screen that carries on with the new Agent', () => {
    const open = jest.fn()
    const renderInline = async (onCreated: jest.Mock, initialHarness = 'claude_code') => {
      await act(async () => {
        root.render(
          <form
            onSubmit={(event) => {
              event.preventDefault()
              open('outer form submitted')
            }}
          >
            <CreateAgentDialog
              organisationId="org-1"
              setupSteps={false}
              initialHarness={initialHarness}
              onCreated={onCreated}
            >
              {(openDialog) => (
                <button type="button" data-testid="own-control" onClick={openDialog}>
                  New Agent
                </button>
              )}
            </CreateAgentDialog>
          </form>
        )
      })
    }

    beforeEach(() => open.mockClear())

    test("shows the caller's own control and no button of its own", async () => {
      await renderInline(jest.fn())
      expect(container.querySelector('[data-testid="own-control"]')).not.toBeNull()
      expect(
        Array.from(container.querySelectorAll('button')).some(
          (button) => button.textContent === 'Create Agent'
        )
      ).toBe(false)
    })

    test('opens on the harness it was given', async () => {
      await renderInline(jest.fn(), 'codex')
      expect(container.querySelector('[aria-label="Codex harness"]')).not.toBeNull()
    })

    test('creates, refreshes the lists, then hands over the Agent and its Workflow', async () => {
      const onCreated = jest.fn()
      const order: string[] = []
      refetchQueries.mockImplementation(async () => {
        order.push('refetched')
      })
      onCreated.mockImplementation(() => order.push('handed over'))
      await renderInline(onCreated)

      await act(async () => {
        container.querySelector<HTMLButtonElement>('form form button[type="submit"]')!.click()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(createAgent).toHaveBeenCalledWith({
        variables: {
          organisationId: 'org-1',
          name: 'amber-cobalt-forest',
          defaultWorkflowName: 'Default',
          harnessType: 'claude_code',
          ...AGENT_KEYS,
        },
      })
      expect(refetchQueries).toHaveBeenCalledWith({
        include: ['GetAgents', 'GetAgentMesh', 'GetOrganisationPlan'],
      })
      expect(onCreated).toHaveBeenCalledWith('agent-1', 'workflow-1')
      expect(order).toEqual(['refetched', 'handed over'])
      // No setup steps, and the form it was opened from is not submitted
      expect(container.textContent).not.toContain('phase auth')
      expect(open).not.toHaveBeenCalled()
      expect(mintInitialToken).not.toHaveBeenCalled()
    })
  })

  test('copies the auth command with this instance as PHASE_HOST', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    await act(async () => {
      root.render(<CreateAgentDialog organisationId="org-1" />)
    })
    const claudeCode = Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (option) => option.textContent?.includes('Claude Code')
    )!
    await act(async () => claudeCode.click())
    await act(async () => {
      container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[title="Copy sign-in command"]')!.click()
    )

    // The command shown stays short; the copied one also names the host.
    expect(
      Array.from(container.querySelectorAll('code')).some(
        (element) => element.textContent === 'phase auth --token-type agent --token-lifetime 30d'
      )
    ).toBe(true)
    expect(writeText).toHaveBeenCalledWith(
      'PHASE_HOST=http://localhost phase auth --token-type agent --token-lifetime 30d'
    )
  })
})
