import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AgentMesh, type AgentMeshPermissions } from '@/components/agents/AgentMesh'
import { buildMeshModel, type MeshModel } from '@/components/agents/AgentMeshUtils'
import { translatePage } from '@/tests/helpers/pageTranslation'
import { type as typeInto } from './customConnectionTestKit'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
// jsdom lacks the Web Animations API that Headless UI checks when a panel opens.
Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] })

jest.mock('@/components/agents/AgentDialogs', () => ({
  CreateAgentDialog: ({ onCreated }: { onCreated?: (agentId: string) => void }) => (
    <button type="button" onClick={() => onCreated?.('agent-9')}>
      stub-create-agent
    </button>
  ),
  MintAgentTokenDialog: ({
    workflows,
    harnessType,
    wrappedKeyring,
    serverSideKeyManagementEnabled,
  }: {
    workflows: Array<{ id: string }>
    harnessType?: string
    wrappedKeyring?: string | null
    serverSideKeyManagementEnabled?: boolean | null
  }) => (
    <button
      type="button"
      data-key={wrappedKeyring}
      data-server-keys={String(serverSideKeyManagementEnabled)}
    >
      stub-mint-token:{workflows[0]?.id}:{harnessType}
    </button>
  ),
}))
jest.mock('@/components/agents/AgentGrantExtras', () => ({
  CanvasGrantDialog: ({
    agentId,
    workflow,
    connection,
    canReadCredentials,
    workflowsHref,
    onDone,
  }: any) => (
    <div
      data-canvas-grant={`${agentId}/${workflow.id}/${connection.id}`}
      data-names={`${workflow.name} > ${connection.name}`}
      data-credentials={String(canReadCredentials)}
      data-href={workflowsHref}
    >
      <button type="button" onClick={onDone}>
        stub-grant-changed
      </button>
    </div>
  ),
}))
const mockPush = jest.fn()
const onGraphChange = jest.fn()
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock('@/components/agents/AgentConnectionDialogs', () => ({
  CreateConnectionDialog: () => <button type="button">stub-create-connection</button>,
}))

const permissions: AgentMeshPermissions = {
  canCreateAgent: true,
  canReadConnections: true,
  canCreateConnection: true,
}

const model = buildMeshModel({
  agents: [
    {
      id: 'agent-1',
      name: 'Deploy bot',
      harnessType: 'CODEX',
      status: 'ACTIVE',
      lastSeenAt: null,
      identityKey: null,
      canMintToken: true,
      wrappedKeyring: 'ph:v1:my-copy',
      serverSideKeyManagementEnabled: false,
    },
  ],
  workflows: [
    {
      id: 'workflow-1',
      name: 'Deploy',
      agentId: 'agent-1',
      grants: [
        {
          id: 'grant-1',
          connection: {
            id: 'connection-1',
            name: 'AWS production',
            serviceType: 'aws',
            state: 'active',
            authentication: {
              id: 'credential-1',
              name: 'EC2 deployer',
              provider: { id: 'aws', name: 'AWS' },
            },
          },
        },
      ],
    },
  ],
  requests: [
    {
      id: 'request-1',
      kind: 'credential_update',
      status: 'pending',
      credentialProvider: 'aws',
      credentialName: 'EC2 deployer',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + (2 * 60 + 5) * 60_000).toISOString(),
      agent: { id: 'agent-1', name: 'Deploy bot' },
      workflow: { id: 'workflow-1', name: 'Deploy' },
    },
  ],
})

// jsdom's selector engine does not know :focus-visible: a test says whose focus it is.
let keyboardFocus = false
const matches = Element.prototype.matches
beforeAll(() => {
  Element.prototype.matches = function (selector: string) {
    return selector === ':focus-visible' ? keyboardFocus : matches.call(this, selector)
  }
})
afterAll(() => {
  Element.prototype.matches = matches
})

describe('AgentMesh', () => {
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

  const renderMesh = async (
    overrides: Partial<AgentMeshPermissions> = {},
    meshModel: MeshModel = model
  ) => {
    await act(async () => {
      root.render(
        <AgentMesh
          organisationId="org-1"
          team="phase"
          model={meshModel}
          services={[{ serviceType: 'aws', displayName: 'AWS', provider: 'aws' }]}
          permissions={{ ...permissions, ...overrides }}
          onGraphChange={onGraphChange}
        />
      )
    })
  }

  test('renders the grant graph with integration credential context and request links', async () => {
    await renderMesh()

    expect(container.textContent).toContain('Deploy bot')
    expect(container.textContent).toContain('AWS production')
    expect(container.textContent).toContain('Integration credentials')
    expect(container.textContent).toContain('EC2 deployer')
    expect(container.textContent).toContain('1 pending request')
    expect(container.textContent).toContain('Credential update · Expires in 2 hours')
    expect(container.textContent).not.toContain('Policy')
    expect(container.textContent?.match(/stub-mint-token/g)).toHaveLength(1)
    expect(container.textContent).toContain('stub-mint-token:workflow-1:CODEX')
    expect(container.querySelector('[data-mesh-node="agent:agent-1"]')).not.toBeNull()
    expect(container.querySelector('[data-mesh-node="connection:connection-1"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-mesh-edges] > g > path')).toHaveLength(1)
    expect(container.querySelector('a[href="/phase/requests?request=request-1"]')).not.toBeNull()
  })

  test('an app Connection card names the app and environments, not a credential', async () => {
    const appConnection = {
      id: 'connection-app',
      name: 'example-app secrets (Development)',
      serviceType: 'phase_app',
      state: 'active',
      authentication: null,
      app: { id: 'app-1', name: 'example-app' },
      environments: [{ id: 'env-1', name: 'Development' }],
      appRestricted: false,
      hiddenEnvironmentCount: 1,
    }
    await renderMesh(
      {},
      buildMeshModel({
        agents: [
          {
            id: 'agent-1',
            name: 'Deploy bot',
            harnessType: 'CLAUDE_CODE',
            status: 'ACTIVE',
            lastSeenAt: null,
            identityKey: null,
            canMintToken: true,
          },
        ],
        workflows: [
          {
            id: 'workflow-1',
            name: 'Deploy',
            agentId: 'agent-1',
            grants: [{ id: 'grant-1', connection: appConnection }],
          },
        ],
        connections: [appConnection],
        requests: [],
      })
    )

    const card = container.querySelector('[data-mesh-node="connection:connection-app"]')!
    expect(card.textContent).toContain('App secrets')
    expect(card.textContent).toContain('example-app · Development')
    expect(card.textContent).toContain("+1 more you can't access")
    expect(card.textContent).toContain('Active')
    expect(card.textContent).toContain('1 workflow')
    expect(card.textContent).not.toContain('Integration credentials')
    expect(card.textContent).not.toContain('Credentials needed')
  })

  // Translation replaces the app's name on a card, which React then can't remove when the app goes
  test.each([
    ['was deleted', { app: null }, 'App deleted'],
    ['is out of reach', { app: null, appRestricted: true }, "An app you can't access"],
  ])(
    'an app Connection card says its app %s on a page the browser has translated',
    async (_name, change, shown) => {
      const mesh = (extra: Record<string, unknown> = {}) =>
        buildMeshModel({
          agents: [],
          workflows: [],
          connections: [
            {
              id: 'connection-app',
              name: 'example-app secrets',
              serviceType: 'phase_app',
              state: 'active',
              authentication: null,
              app: { id: 'app-1', name: 'example-app' },
              environments: [{ id: 'env-1', name: 'Development' }],
              ...extra,
            },
          ],
          requests: [],
        })
      await renderMesh({}, mesh())
      const target = container.querySelector(
        '[data-mesh-node="connection:connection-app"] .text-xs .truncate'
      )!
      expect(target.textContent).toBe('example-app · Development')

      translatePage(document.body)
      await renderMesh({}, mesh({ ...change, environments: [] }))

      expect(target.textContent).toBe(shown)
    }
  )

  test('draws one connector between the Workflow row and the Connection card', async () => {
    await renderMesh()

    expect(container.querySelectorAll('[data-mesh-edges] > g > path')).toHaveLength(1)
  })

  test('lists Workflows one per line with a single token action per Agent', async () => {
    const connection = { id: 'connection-1', name: 'AWS production', serviceType: 'aws' }
    const agentInput = (id: string, name: string) => ({
      id,
      name,
      harnessType: 'CODEX',
      status: 'ACTIVE',
      identityKey: null,
      canMintToken: true,
    })
    await renderMesh(
      {},
      buildMeshModel({
        agents: [agentInput('agent-1', 'Deploy bot'), agentInput('agent-2', 'Audit bot')],
        workflows: [
          {
            id: 'releases',
            name: 'Releases',
            agentId: 'agent-1',
            createdAt: '2026-09-02T00:00:00Z',
            grants: [{ connection }],
          },
          {
            id: 'default',
            name: 'Default',
            agentId: 'agent-1',
            createdAt: '2026-09-01T00:00:00Z',
            grants: [],
          },
          { id: 'audit', name: 'Audit', agentId: 'agent-2', grants: [{ connection }] },
        ],
      })
    )

    const card = container.querySelector('[data-mesh-node="agent:agent-1"]')!
    const rows = Array.from(card.querySelectorAll('[data-mesh-node^="workflow:"]'))
    expect(rows.map((row) => row.textContent)).toEqual([
      'DefaultNo Connections',
      'Releases1 Connection',
    ])
    // One token dialog per card, opening on the default Workflow.
    expect(card.textContent?.match(/stub-mint-token/g)).toHaveLength(1)
    expect(card.textContent).toContain('stub-mint-token:default:CODEX')

    // Hovering a Workflow dims its siblings and the other Agent's connector.
    await act(async () => {
      rows[1].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(rows[0].className).toContain('opacity-30')
    expect(rows[1].className).not.toContain('opacity-30')
    const edgeOpacity = Array.from(container.querySelectorAll('[data-mesh-edges] > g')).map(
      (edge) => (edge.getAttribute('class')?.includes('opacity-80') ? 'lit' : 'dimmed')
    )
    expect(edgeOpacity.sort()).toEqual(['dimmed', 'lit'])
  })

  describe('a grant that ends', () => {
    const NOW = Date.parse('2026-12-09T12:00:00Z')
    const connection = (id: string, name: string) => ({ id, name, serviceType: 'aws' })
    const agentInput = (id: string, name: string) => ({
      id,
      name,
      harnessType: 'CODEX',
      status: 'ACTIVE',
      identityKey: null,
      canMintToken: true,
    })
    const expiring = (expiresAt: string | null) =>
      buildMeshModel({
        agents: [agentInput('agent-1', 'Deploy bot'), agentInput('agent-2', 'Audit bot')],
        workflows: [
          {
            id: 'deploy',
            name: 'Deploy',
            agentId: 'agent-1',
            grants: [{ id: 'grant-1', expiresAt, connection: connection('aws', 'AWS') }],
          },
          {
            id: 'audit',
            name: 'Audit',
            agentId: 'agent-2',
            grants: [{ id: 'grant-2', connection: connection('logs', 'Logs') }],
          },
        ],
      })
    const clocks = () => Array.from(container.querySelectorAll<HTMLElement>('[data-mesh-expiry]'))
    // The one note of a connector, shown while the pointer is on its line or its clock.
    const hint = () => container.querySelector('[data-mesh-edge-hint]')?.textContent ?? null
    const point = async (target: Element, type: 'mouseover' | 'mouseout' = 'mouseover') =>
      act(async () => {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true }))
      })

    beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(NOW))
    afterEach(() => jest.restoreAllMocks())

    test('shows a clock on its connector alone, saying when it expires', async () => {
      await renderMesh({}, expiring('2026-12-09T15:00:00Z'))

      expect(container.querySelectorAll('[data-mesh-edges] > g > path')).toHaveLength(2)
      expect(clocks()).toHaveLength(1)
      expect(clocks()[0].querySelector('svg')).not.toBeNull()
      // The clock is the icon alone: what it says is the connector's note.
      expect(clocks()[0].textContent).toBe('')
      expect(hint()).toBeNull()
      await point(clocks()[0])
      expect(hint()).toBe('Expires in 3 hours')
      await point(clocks()[0], 'mouseout')
      expect(hint()).toBeNull()
    })

    test.each([
      ['2026-12-11T12:00:00Z', 'Expires in 2 days'],
      ['2026-12-09T12:20:00Z', 'Expires in 20 minutes'],
      ['2026-12-09T11:55:00Z', 'Expired 5 minutes ago'],
    ])('a grant ending at %s reads "%s"', async (expiresAt, text) => {
      await renderMesh({}, expiring(expiresAt))
      await point(clocks()[0])

      expect(hint()).toBe(text)
    })

    test('a grant with no end has no clock', async () => {
      await renderMesh({}, expiring(null))

      expect(clocks()).toHaveLength(0)
    })

    test('the hover reads the time again, and a new end shows without a new line', async () => {
      await renderMesh({}, expiring('2026-12-09T15:00:00Z'))
      ;(Date.now as jest.Mock).mockReturnValue(NOW + 2 * 60 * 60 * 1000)
      await point(clocks()[0])
      expect(hint()).toBe('Expires in 1 hour')

      // jsdom measures every card at the same place, so the line itself does not change.
      ;(Date.now as jest.Mock).mockReturnValue(NOW)
      await point(clocks()[0], 'mouseout')
      await renderMesh({}, expiring('2026-12-10T12:00:00Z'))
      await point(clocks()[0])
      expect(hint()).toBe('Expires in 1 day')
    })

    test('dims with its connector while another Agent is in focus', async () => {
      await renderMesh({}, expiring('2026-12-09T15:00:00Z'))

      await act(async () => {
        container
          .querySelector('[data-mesh-node="agent:agent-2"]')!
          .dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      })
      expect(clocks()[0].className).toContain('opacity-10')
    })

    describe('for a member who may manage grants', () => {
      const manage = { canManageGrants: true, canReadCredentials: true }
      // Each connector has a target for the pointer and a button for the keyboard.
      const controls = () =>
        Array.from(
          container.querySelectorAll<SVGPathElement>(
            '[data-mesh-edge-controls] [data-mesh-edge-pointer]'
          )
        )
      const buttons = () =>
        Array.from(
          container.querySelectorAll<SVGPathElement>('[data-mesh-edge-controls] [role="button"]')
        )
      const opened = () => container.querySelector<HTMLElement>('[data-canvas-grant]')
      const lines = () =>
        Array.from(container.querySelectorAll<SVGPathElement>('[data-mesh-edges] > g > path'))

      test('every connector is a control that names what it joins', async () => {
        await renderMesh(manage, expiring('2026-12-09T15:00:00Z'))

        expect(buttons().map((button) => button.getAttribute('aria-label'))).toEqual([
          "Manage Deploy's access to AWS",
          "Manage Audit's access to Logs",
        ])
        for (const button of buttons()) {
          expect(button.getAttribute('tabindex')).toBe('0')
          expect(button.style.pointerEvents).toBe('none')
        }
        expect(controls()).toHaveLength(2)
        for (const control of controls()) {
          // Only the stroke takes the pointer: the cards under the layer stay reachable.
          expect(control.style.pointerEvents).toBe('stroke')
          // Not focusable: a dialog that closes has no clicked line to hand the focus back to.
          expect(control.hasAttribute('tabindex')).toBe(false)
        }
        expect(opened()).toBeNull()
      })

      test('a click opens the grant of that Workflow and Connection', async () => {
        await renderMesh(manage, expiring('2026-12-09T15:00:00Z'))
        await act(async () => {
          controls()[1].dispatchEvent(new MouseEvent('click', { bubbles: true }))
        })

        expect(opened()!.dataset.canvasGrant).toBe('agent-2/audit/logs')
        expect(opened()!.dataset.names).toBe('Audit > Logs')
        expect(opened()!.dataset.credentials).toBe('true')
        expect(opened()!.dataset.href).toBe('/phase/agents/agent-2/workflows')

        // A change in the dialog redraws the canvas.
        await act(async () => opened()!.querySelector('button')!.click())
        expect(onGraphChange).toHaveBeenCalled()
      })

      test('Enter and Space open it from the keyboard', async () => {
        await renderMesh(manage, expiring(null))
        for (const key of ['Enter', ' ']) {
          await act(async () => {
            buttons()[0].dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
          })
          expect(opened()!.dataset.canvasGrant).toBe('agent-1/deploy/aws')
        }
      })

      test('pointing at a connector thickens its line and says what a click does', async () => {
        await renderMesh(manage, expiring(null))
        expect(hint()).toBeNull()

        await point(controls()[0])
        expect(hint()).toBe('Click to manage')
        expect(lines().map((line) => line.getAttribute('stroke-width'))).toEqual(['3', '1.5'])

        await point(controls()[0], 'mouseout')
        expect(hint()).toBeNull()
        expect(lines().map((line) => line.getAttribute('stroke-width'))).toEqual(['1.5', '1.5'])
      })

      test('the line and its clock say the same thing and light the same line', async () => {
        await renderMesh(manage, expiring('2026-12-09T15:00:00Z'))

        for (const target of [controls()[0], clocks()[0]]) {
          await point(target)
          expect(hint()).toBe('Expires in 3 hours · Click to manage')
          expect(container.querySelectorAll('[data-mesh-edge-hint]')).toHaveLength(1)
          expect(lines().map((line) => line.getAttribute('stroke-width'))).toEqual(['3', '1.5'])
          await point(target, 'mouseout')
          expect(hint()).toBeNull()
        }
        // A connector with no end says only what a click does.
        await point(controls()[1])
        expect(hint()).toBe('Click to manage')
      })

      test('a click leaves the line unlit', async () => {
        await renderMesh(manage, expiring(null))
        await point(controls()[0])
        expect(hint()).not.toBeNull()

        await act(async () => {
          controls()[0].dispatchEvent(new MouseEvent('click', { bubbles: true }))
        })
        expect(opened()).not.toBeNull()
        expect(hint()).toBeNull()
        expect(lines().map((line) => line.getAttribute('stroke-width'))).toEqual(['1.5', '1.5'])

        // The pointer may still be on the line when the dialog closes: a move lights it again.
        await act(async () => {
          controls()[0].dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
        })
        expect(hint()).not.toBeNull()
      })

      test('only focus from the keyboard lights a line', async () => {
        await renderMesh(manage, expiring(null))
        const focus = async (type: 'focusin' | 'focusout') =>
          act(async () => {
            buttons()[0].dispatchEvent(new FocusEvent(type, { bubbles: true }))
          })

        // Focus that a dialog closed with the mouse hands back: there, but not shown.
        keyboardFocus = false
        await focus('focusin')
        expect(hint()).toBeNull()
        await focus('focusout')

        keyboardFocus = true
        await focus('focusin')
        expect(hint()).toBe('Press Enter to manage')
        expect(lines().map((line) => line.getAttribute('stroke-width'))).toEqual(['3', '1.5'])
        await focus('focusout')
        expect(hint()).toBeNull()
      })

      test('a click on the clock opens the grant, as a click on its line does', async () => {
        await renderMesh(manage, expiring('2026-12-09T15:00:00Z'))
        await point(clocks()[0])

        await act(async () => clocks()[0].click())
        expect(opened()!.dataset.canvasGrant).toBe('agent-1/deploy/aws')
        expect(hint()).toBeNull()
      })
    })

    test('for a member who may not manage grants, the clock only says when access ends', async () => {
      await renderMesh({}, expiring('2026-12-09T15:00:00Z'))

      expect(container.querySelector('[data-mesh-edge-controls]')).toBeNull()
      await point(clocks()[0])
      expect(hint()).toBe('Expires in 3 hours')
      // Nothing to click, so the line does not thicken.
      expect(
        Array.from(container.querySelectorAll('[data-mesh-edges] > g > path')).map((line) =>
          line.getAttribute('stroke-width')
        )
      ).toEqual(['1.5', '1.5'])
      await act(async () => clocks()[0].click())
      expect(container.querySelector('[data-canvas-grant]')).toBeNull()
    })
  })

  test('the pending alert filters the canvas to Agents with pending requests', async () => {
    const agentInput = (id: string, name: string) => ({
      id,
      name,
      harnessType: 'CODEX',
      status: 'ACTIVE',
      identityKey: null,
      canMintToken: false,
    })
    const connection = (id: string) => ({ id, name: id, serviceType: 'aws' })
    await renderMesh(
      {},
      buildMeshModel({
        agents: [agentInput('agent-1', 'Deploy bot'), agentInput('agent-2', 'Audit bot')],
        workflows: [
          {
            id: 'deploy',
            name: 'Deploy',
            agentId: 'agent-1',
            grants: [{ connection: connection('aws') }],
          },
          {
            id: 'audit',
            name: 'Audit',
            agentId: 'agent-2',
            grants: [{ connection: connection('logs') }],
          },
        ],
        requests: [
          {
            id: 'request-1',
            kind: 'setup',
            status: 'pending',
            createdAt: new Date().toISOString(),
            agent: { id: 'agent-1' },
            workflow: { id: 'deploy', name: 'Deploy' },
          },
        ],
      })
    )

    const toggle = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === 'Pending requests1'
    )!
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    const cards = () =>
      Array.from(
        container.querySelectorAll('[data-mesh-node^="agent:"], [data-mesh-node^="connection:"]')
      )
        .map((card) => card.getAttribute('data-mesh-node'))
        .sort()
    const counts = () =>
      Array.from(container.querySelectorAll('[data-mesh-column] h3')).map(
        (heading) => heading.textContent
      )

    await act(async () => toggle.click())

    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    // The warning Button while on.
    expect(toggle.className).toContain('bg-amber-700')
    expect(cards()).toEqual(['agent:agent-1', 'connection:aws'])
    expect(counts()).toEqual(['Agents1/2', 'Connections1/2'])

    await act(async () => toggle.click())

    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(cards()).toEqual(['agent:agent-1', 'agent:agent-2', 'connection:aws', 'connection:logs'])
    expect(counts()).toEqual(['Agents2', 'Connections2'])
  })

  describe('filter chips', () => {
    const agentInput = (id: string, harnessType: string) => ({
      id,
      name: id,
      harnessType,
      status: 'ACTIVE',
      identityKey: null,
      canMintToken: false,
    })
    const grant = (id: string, serviceType: string) => ({
      connection: { id, name: id, serviceType },
    })
    const chipModel = () =>
      buildMeshModel({
        agents: [
          agentInput('claude', 'CLAUDE_CODE'),
          agentInput('codex', 'CODEX'),
          agentInput('second-codex', 'CODEX'),
        ],
        workflows: [
          { id: 'w-claude', name: 'Default', agentId: 'claude', grants: [grant('aws', 'aws')] },
          {
            id: 'w-codex',
            name: 'Default',
            agentId: 'codex',
            grants: [grant('orders', 'postgres')],
          },
          {
            id: 'w-second',
            name: 'Default',
            agentId: 'second-codex',
            grants: [grant('aws', 'aws')],
          },
        ],
      })
    const chips = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[role="group"][aria-label="Filter the canvas"] button'
        )
      )
    const chip = (label: string) => chips().find((button) => button.textContent?.startsWith(label))!
    const cards = () =>
      Array.from(
        container.querySelectorAll('[data-mesh-node^="agent:"], [data-mesh-node^="connection:"]')
      )
        .map((card) => card.getAttribute('data-mesh-node'))
        .sort()

    test('a chip per harness in use, with its count', async () => {
      await renderMesh({}, chipModel())

      expect(chips().map((button) => button.textContent)).toEqual(['Claude Code1', 'Codex2'])
    })

    test('no chips for a harness every Agent shares', async () => {
      await renderMesh()

      // Only the pending requests chip, since the one Agent shares its harness with itself.
      expect(chips().map((button) => button.textContent)).toEqual(['Pending requests1'])
    })

    test('a harness keeps its Agents and their Connections', async () => {
      await renderMesh({}, chipModel())

      await act(async () => chip('Codex').click())
      expect(chip('Codex').getAttribute('aria-pressed')).toBe('true')
      // The primary Button while on, the secondary one while off.
      expect(chip('Codex').className).toContain('bg-zinc-900')
      expect(chip('Claude Code').className).toContain('bg-zinc-100')
      // The black OpenAI mark takes the chip's text colour; brand colours stay.
      const mark = (label: string) => chip(label).querySelector('svg')!.getAttribute('class')
      expect(mark('Codex')).not.toContain('text-zinc-900')
      expect(mark('Claude Code')).toContain('text-[#D97757]')
      expect(cards()).toEqual([
        'agent:codex',
        'agent:second-codex',
        'connection:aws',
        'connection:orders',
      ])

      // Chips in one group add up.
      await act(async () => chip('Claude Code').click())
      expect(cards()).toHaveLength(5)
      expect(mark('Claude Code')).toContain('text-[#D97757]')

      // Turning one off narrows the canvas again.
      await act(async () => chip('Codex').click())
      expect(cards()).toEqual(['agent:claude', 'connection:aws'])
      expect(
        Array.from(container.querySelectorAll('[data-mesh-column] h3')).map(
          (heading) => heading.textContent
        )
      ).toEqual(['Agents1/3', 'Connections1/2'])
    })

    test('an emptied column names the filters, and resets them', async () => {
      await renderMesh({}, chipModel())
      const placeholders = () =>
        Array.from(container.querySelectorAll('[data-mesh-column]')).map(
          (column) => column.querySelector('.border-dashed')?.textContent ?? null
        )
      const button = (label: string) =>
        Array.from(container.querySelectorAll('button')).find(
          (element) => element.textContent === label
        )!

      // A harness chip on, and a search that matches nothing.
      const search = container.querySelector<HTMLInputElement>(
        'input[aria-label="Search the canvas"]'
      )!
      const type = async (value: string) =>
        act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
            search,
            value
          )
          search.dispatchEvent(new Event('input', { bubbles: true }))
        })
      await act(async () => chip('Claude Code').click())
      await type('nothing like this')
      // Neither column has a match: one empty state for the whole canvas.
      expect(placeholders()).toEqual([null, null])
      expect(container.querySelectorAll('[data-mesh-empty]')).toHaveLength(1)
      expect(container.querySelector('[data-mesh-empty]')!.textContent).toBe(
        'No matchesNo Agents or Connections match these filters.Reset filters'
      )

      await act(async () => button('Reset filters').click())
      expect(cards()).toHaveLength(5)
      expect(chip('Claude Code').getAttribute('aria-pressed')).toBe('false')
      expect(search.value).toBe('')

      await type('nothing like this')
      expect(placeholders()).toEqual([null, null])
      expect(container.querySelector('[data-mesh-empty]')!.textContent).toBe(
        'No matchesNo Agents or Connections match this search.Clear search'
      )
      await act(async () => button('Clear search').click())
      expect(search.value).toBe('')
      expect(cards()).toHaveLength(5)
    })

    // Translation replaces the words of "no match", which React then can't remove for "none yet"
    test('an unmatched column says "none yet" on a page the browser has translated', async () => {
      await renderMesh({}, chipModel())
      await typeInto(
        container.querySelector<HTMLInputElement>('input[aria-label="Search the canvas"]')!,
        'orders'
      )
      const placeholder = container.querySelector('[data-mesh-column] .border-dashed')!
      expect(placeholder.textContent).toBe('No Agents match this search.')

      translatePage(document.body)
      // The last Agent is deleted; a Connection that matches the search stays.
      await renderMesh(
        {},
        buildMeshModel({
          agents: [],
          workflows: [],
          connections: [{ id: 'orders', name: 'orders', serviceType: 'postgres' }],
        })
      )

      expect(placeholder.textContent).toBe(
        'No Agents yet. Create an Agent to start building the graph.'
      )
    })

    test('says "none yet" only when there are none', async () => {
      await renderMesh({}, buildMeshModel({ agents: [], workflows: [] }))

      expect(container.textContent).toContain('No Agents yet.')
      expect(container.textContent).toContain('No Connections yet.')
    })

    describe('more than three options', () => {
      const workflow = (agentId: string, connectionId: string, serviceType: string) => ({
        id: `w-${agentId}`,
        name: 'Default',
        agentId,
        grants: [grant(connectionId, serviceType)],
      })
      const dropdowns = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>(
            '[role="group"][aria-label="Filter the canvas"] button[aria-expanded]'
          )
        )
      const rows = (title: string) =>
        Array.from(
          container.querySelectorAll<HTMLLabelElement>(
            `[role="group"][aria-label="${title}"] label`
          )
        )
      // What a screen reader reads: the labels kept only to reserve width are hidden.
      const shownText = (element: Element) => {
        const copy = element.cloneNode(true) as Element
        copy.querySelectorAll('[aria-hidden="true"]').forEach((node) => node.remove())
        return copy.textContent
      }
      const checked = (row: HTMLLabelElement) =>
        row.querySelector('[role="checkbox"]')!.getAttribute('aria-checked')
      const reset = () =>
        Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent === 'Reset filter'
        )

      test('fold into one dropdown, which filters like the chips', async () => {
        await renderMesh(
          {},
          buildMeshModel({
            agents: [
              agentInput('claude', 'CLAUDE_CODE'),
              agentInput('codex', 'CODEX'),
              agentInput('second-codex', 'CODEX'),
              agentInput('opencode', 'OPENCODE'),
              agentInput('other', 'OTHER'),
            ],
            workflows: [
              workflow('claude', 'aws', 'aws'),
              workflow('codex', 'orders', 'postgres'),
              workflow('second-codex', 'aws', 'aws'),
              workflow('opencode', 'aws', 'aws'),
              workflow('other', 'aws', 'aws'),
            ],
          })
        )

        // Four harnesses take one trigger.
        const trigger = dropdowns()[0]
        expect(dropdowns()).toHaveLength(1)
        expect(chips().map(shownText)).toEqual(['Harness'])
        // Every label it can show is laid out invisibly, so choosing never resizes the trigger.
        expect(
          Array.from(trigger.querySelectorAll('.invisible')).map((label) => label.textContent)
        ).toEqual(['Harness', 'Claude Code+3', 'Codex+3', 'OpenCode+3', 'Other+3'])
        expect(rows('Harness')).toHaveLength(0)

        await act(async () => trigger.click())
        expect(trigger.getAttribute('aria-expanded')).toBe('true')
        expect(rows('Harness').map((row) => row.textContent)).toEqual([
          'Claude Code1',
          'Codex2',
          'OpenCode1',
          'Other1',
        ])
        expect(reset()!.disabled).toBe(true)

        // A click anywhere on a row toggles it.
        await act(async () => rows('Harness')[1].click())
        expect(checked(rows('Harness')[1])).toBe('true')
        expect(cards()).toEqual([
          'agent:codex',
          'agent:second-codex',
          'connection:aws',
          'connection:orders',
        ])
        // The trigger takes the primary Button and names the choice.
        expect(shownText(trigger)).toBe('Codex')
        expect(trigger.className).toContain('bg-zinc-900')

        // Its checkbox toggles too, and the trigger counts the other choices.
        await act(async () =>
          rows('Harness')[2].querySelector<HTMLButtonElement>('[role="checkbox"]')!.click()
        )
        expect(shownText(trigger)).toBe('Codex+1')
        expect(cards()).toHaveLength(5)

        await act(async () => reset()!.click())
        expect(shownText(trigger)).toBe('Harness')
        expect(trigger.className).not.toContain('bg-zinc-900')
        expect(rows('Harness').map(checked)).toEqual(['false', 'false', 'false', 'false'])
        expect(cards()).toHaveLength(7)
      })
    })
  })

  describe('request lines', () => {
    // Deploy updates aws credentials; Reports asks for a new billing Connection.
    const requestModel = () =>
      buildMeshModel({
        agents: [
          {
            id: 'agent-1',
            name: 'Deploy bot',
            harnessType: 'CODEX',
            status: 'ACTIVE',
            identityKey: null,
            canMintToken: false,
          },
        ],
        workflows: [
          {
            id: 'deploy',
            name: 'Deploy',
            agentId: 'agent-1',
            grants: [{ connection: { id: 'aws', name: 'aws', serviceType: 'aws' } }],
          },
          { id: 'reports', name: 'Reports', agentId: 'agent-1', grants: [] },
        ],
        connections: [{ id: 'billing', name: 'billing', serviceType: 'aws' }],
        requests: [
          {
            id: 'update',
            kind: 'credential_update',
            status: 'pending',
            createdAt: new Date().toISOString(),
            agent: { id: 'agent-1' },
            workflow: { id: 'deploy', name: 'Deploy' },
            connection: { id: 'aws', name: 'aws' },
          },
          {
            id: 'setup',
            kind: 'setup',
            status: 'pending',
            createdAt: new Date().toISOString(),
            agent: { id: 'agent-1' },
            workflow: { id: 'reports', name: 'Reports' },
            connection: { id: 'billing', name: 'billing' },
          },
        ],
      })
    const hover = async (element: Element) => {
      await act(async () => {
        element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      })
    }
    const amberLines = () =>
      Array.from(container.querySelectorAll('[data-mesh-edges] path.stroke-amber-500')).map(
        (path) => (path.getAttribute('stroke-dasharray') ? 'dotted' : 'solid')
      )
    const greenLines = () =>
      container.querySelectorAll('[data-mesh-edges] path.stroke-emerald-500').length

    test('show only for the hovered scope', async () => {
      await renderMesh({}, requestModel())
      expect(amberLines()).toEqual([])

      // A request on an existing grant turns its green line amber.
      await hover(container.querySelector('[data-mesh-request="update"]')!)
      expect(amberLines()).toEqual(['solid'])
      expect(greenLines()).toBe(0)

      await hover(container.querySelector('[data-mesh-request="setup"]')!)
      expect(amberLines()).toEqual(['dotted'])

      await hover(container.querySelector('[data-mesh-node="workflow:reports"]')!)
      expect(amberLines()).toEqual(['dotted'])

      await hover(container.querySelector('[data-mesh-node="connection:billing"]')!)
      expect(amberLines()).toEqual(['dotted'])

      await hover(container.querySelector('[data-mesh-node="agent:agent-1"] a')!)
      expect(amberLines().sort()).toEqual(['dotted', 'solid'])
    })

    test('a Connection card is outlined for a pending request but does not repeat it', async () => {
      await renderMesh({}, requestModel())

      const billing = container.querySelector('[data-mesh-node="connection:billing"]')!
      // The request is listed once, on the Agent's card.
      expect(billing.querySelector('section[aria-label^="Pending requests"]')).toBeNull()
      expect(billing.textContent).not.toContain('pending request')
      // Outlined, like an Agent card with pending requests.
      expect(billing.className).toContain('border-amber-500/60')
    })

    test('all show while the pending filter is on', async () => {
      await renderMesh({}, requestModel())

      await act(async () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
          .find((button) => button.textContent === 'Pending requests2')!
          .click()
      )

      expect(amberLines().sort()).toEqual(['dotted', 'solid'])
      // The Connection only a request names stays on the filtered canvas.
      expect(container.querySelector('[data-mesh-node="connection:billing"]')).not.toBeNull()
    })
  })

  test('opens the new Agent after creation', async () => {
    await renderMesh()

    await act(async () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'stub-create-agent')!
        .click()
    )

    expect(mockPush).toHaveBeenCalledWith('/phase/agents/agent-9')
  })

  // Translation replaces the restricted notice's words, which React then can't remove for others
  test('a restricted Connections column opens on a page the browser has translated', async () => {
    const none = buildMeshModel({ agents: [], workflows: [] })
    await renderMesh({ canReadConnections: false }, none)
    const placeholder = container.querySelectorAll('[data-mesh-column] .border-dashed')[1]
    expect(placeholder.textContent).toBe('Connections are restricted for your role.')

    translatePage(document.body)
    await renderMesh({ canReadConnections: true }, none)

    expect(placeholder.textContent).toBe(
      'No Connections yet. Create one to define a trusted service endpoint for your Agents.'
    )
  })

  test('permission-gates additive Agent and Connection actions', async () => {
    await renderMesh({ canCreateAgent: false, canCreateConnection: false })

    expect(container.textContent).not.toContain('stub-create-agent')
    expect(container.textContent).not.toContain('stub-create-connection')
    expect(container.textContent).toContain('stub-mint-token:workflow-1:CODEX')
  })

  test("a card's token dialog is given the member's copy of the Agent's key", async () => {
    await renderMesh()

    const mint = Array.from(container.querySelectorAll('button')).find((element) =>
      element.textContent?.startsWith('stub-mint-token')
    )!
    expect(mint.dataset.key).toBe('ph:v1:my-copy')
    expect(mint.dataset.serverKeys).toBe('false')
  })
})
