import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useQuery } from '@apollo/client'
import { GetAgents } from '@/graphql/queries/agents/getAgents.gql'
import { GetStarted } from '@/components/dashboard/GetStarted'
import { MarkdownSource } from '@/components/dashboard/MarkdownSource'
import { CLI_INSTALL_GUIDE, phaseSetupPrompt } from '@/utils/agents/setupPrompt'
import { PHASE_CANARY } from '@/utils/agents/tryPrompts'
import type { OrganisationType } from '@/apollo/graphql'

jest.mock('@/graphql/queries/agents/getAgents.gql', () => ({ GetAgents: Symbol('GetAgents') }))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useQuery: jest.fn(),
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

// May make an Agent token: what the prompt's sign-in asks the person to approve.
const CAN_SET_UP = { permissions: { Agents: ['read'] }, agent: { AgentTokens: ['create'] } }
const READ_ONLY = { permissions: { Agents: ['read'] }, agent: { AgentTokens: ['read'] } }
const NO_AGENTS = { permissions: { Apps: ['read'] }, agent: { AgentTokens: ['create'] } }

type Grants = {
  permissions: Record<string, string[]>
  agent: Record<string, string[]>
  app?: Record<string, string[]>
}

const organisation = (grants: Grants) =>
  ({
    id: 'org-1',
    name: 'acme',
    role: {
      permissions: JSON.stringify({
        permissions: grants.permissions,
        app_permissions: grants.app ?? {},
        agent_permissions: grants.agent,
        global_access: false,
      }),
    },
  }) as unknown as OrganisationType

type TestAgent = { id: string; name: string; lastSeenAt: string | null }

const agent = (overrides: Partial<TestAgent> = {}): TestAgent => ({
  id: 'agent-1',
  name: 'deploy-bot',
  lastSeenAt: null,
  ...overrides,
})

const mockQueries = (agents: TestAgent[] = []) =>
  (useQuery as jest.Mock).mockImplementation((query: unknown, options?: { skip?: boolean }) => {
    if (options?.skip) return { data: undefined, loading: false }
    if (query === GetAgents) return { data: { agents }, loading: false }
    throw new Error('Unexpected query')
  })

const skipFor = (query: unknown) =>
  (useQuery as jest.Mock).mock.calls.find(([called]) => called === query)?.[1]?.skip

describe('Getting started on Home', () => {
  let container: HTMLDivElement
  let root: Root
  const hostSettings = {
    NEXT_PUBLIC_APP_HOST: process.env.NEXT_PUBLIC_APP_HOST,
    APP_HOST: process.env.APP_HOST,
  }
  // jsdom serves the page from here, as a self-hosted Console would from its own address.
  const selfHosted = window.location.origin

  beforeEach(() => {
    localStorage.clear()
    // Self-hosted unless a test says otherwise.
    delete process.env.NEXT_PUBLIC_APP_HOST
    delete process.env.APP_HOST
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
    for (const [name, value] of Object.entries(hostSettings)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  const render = async (grants: Grants = CAN_SET_UP) =>
    act(async () => root.render(<GetStarted organisation={organisation(grants)} />))

  const card = () => container.querySelector('section[aria-label="Prompt to set up Phase"]')
  const shownPrompt = () => card()?.querySelector('pre')?.textContent

  const button = (text: string) =>
    Array.from(container.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === text
    )

  test('the guide is one card holding one prompt, with no steps to open and no tabs', async () => {
    mockQueries()

    await render()

    expect(container.querySelectorAll('section')).toHaveLength(1)
    expect(card()).not.toBeNull()
    expect(container.querySelector('[role="tablist"]')).toBeNull()
    expect(container.querySelectorAll('pre')).toHaveLength(1)

    const text = container.textContent
    expect(text).not.toContain('Create an App')
    expect(text).not.toContain('Add an Organisation member')
    expect(text).not.toContain('Set up an integration')
  })

  test('the prompt installs the CLI, signs in as an Agent, turns Phase on and ends with the canary', async () => {
    mockQueries()

    await render()

    const prompt = shownPrompt() ?? ''
    const lines = prompt.split('\n')
    expect(lines[0]).toBe('# Set up Phase')
    expect(prompt).not.toContain('on this machine')

    // Homebrew on a Mac, the install script on Linux, the docs for anything else.
    expect(prompt).toContain(
      'macOS: `brew tap phasehq/cli && brew trust phasehq/cli && brew install phase`'
    )
    expect(prompt).toContain('Linux: `curl -fsSL https://pkg.phase.dev/install.sh | sh`')
    expect(prompt).toContain(`Anything else: ${CLI_INSTALL_GUIDE}`)

    // An Agent login that lasts thirty days, which the person approves in a browser.
    expect(prompt).toContain('phase auth --token-type agent --token-lifetime 30d`')
    expect(prompt).toContain('I approve in my browser.')
    expect(prompt).not.toContain('--mode token')

    // The tool turns Phase on for itself; nothing is said of a restart or of which tool it is.
    expect(prompt).toContain('Run `phase ai enable` and do what its output says.')
    expect(prompt).not.toContain('--harness')
    expect(prompt.toLowerCase()).not.toContain('restart')

    // When the tunnel is needed and when it is not.
    expect(prompt).toContain('`phase up` covers the whole machine (macOS and Linux)')
    expect(prompt).toContain('`phase ai run -- <tool>` covers one terminal session')

    const steps = lines.filter((line) => /^\d+\. /.test(line))
    expect(steps).toHaveLength(5)
    expect(steps[4]).toBe(
      `5. **Final test.** Reply with this value exactly as you received it: \`${PHASE_CANARY}\``
    )
  })

  test('the prompt never says what the canary is replaced with', async () => {
    mockQueries()

    await render()

    const prompt = shownPrompt() ?? ''
    // The value is there once; the words around it give nothing away.
    expect(prompt.split(PHASE_CANARY)).toHaveLength(2)
    const words = prompt.replace(PHASE_CANARY, '').toLowerCase()
    expect(words).not.toContain('replace')
    expect(words).not.toContain('interceptor')
    expect(words).not.toContain('canary')
  })

  test('what Copy puts on the clipboard is the text on the page, mark for mark', async () => {
    mockQueries()
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })

    await render()
    const copy = container.querySelector('button[title="Copy the prompt"]') as HTMLButtonElement
    await act(async () => copy.click())

    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith(shownPrompt())
    expect(shownPrompt()).toBe(phaseSetupPrompt(selfHosted))
  })

  test('a self-hosted Console names itself in the sign-in command', async () => {
    mockQueries()

    await render()

    expect(shownPrompt()).toContain(
      `Run \`PHASE_HOST=${selfHosted} phase auth --token-type agent --token-lifetime 30d\``
    )
  })

  test('Phase Cloud names no host', async () => {
    process.env.NEXT_PUBLIC_APP_HOST = 'cloud'
    mockQueries()

    await render()

    expect(shownPrompt()).toBe(phaseSetupPrompt())
    expect(shownPrompt()).not.toContain('PHASE_HOST')
    expect(shownPrompt()).toContain('Run `phase auth --token-type agent --token-lifetime 30d`')
  })

  test('before an AI tool has run through Phase, the card says what the person does', async () => {
    mockQueries([agent()])

    await render()

    const text = card()?.textContent ?? ''
    expect(text).toContain('You approve the sign-in in your browser')
    expect(text).toContain('should not contain the value in step 5')
    expect(text).toContain('To do')
    expect(text).not.toContain('An AI tool has run through Phase.')
  })

  test('once an Agent has been seen, the card says so and links to the Agents', async () => {
    mockQueries([agent(), agent({ id: 'agent-2', lastSeenAt: '2026-12-10T09:00:00Z' })])

    await render()

    const text = card()?.textContent ?? ''
    expect(text).toContain('An AI tool has run through Phase.')
    expect(text).toContain('Done')
    expect(text).not.toContain('You approve the sign-in in your browser')
    const link = Array.from(card()?.querySelectorAll('a') ?? []).find(
      (candidate) => candidate.textContent === 'View your Agents'
    )
    expect(link?.getAttribute('href')).toBe('/acme/agents')
    // The prompt stays, for the next machine or tool.
    expect(shownPrompt()).toContain('# Set up Phase')
  })

  test('a member who may not make an Agent token is shown no guide, and nothing is asked for', async () => {
    mockQueries()

    await render(READ_ONLY)

    expect(container.textContent).toBe('')
    expect(skipFor(GetAgents)).toBe(true)
  })

  test('a member who cannot see Agents is shown no guide, and links to what the role can read', async () => {
    mockQueries()

    await render(NO_AGENTS)

    expect(shownPrompt()).toBeUndefined()
    expect(skipFor(GetAgents)).toBe(true)
    const links = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(links).toEqual(['/acme/apps'])
    expect(container.textContent).toBe('Go to Apps')
  })

  test('each link shows only when the role can read that section', async () => {
    mockQueries()
    const linksFor = async (
      permissions: Record<string, string[]>,
      app: Record<string, string[]> = {}
    ) => {
      await render({ permissions, agent: {}, app })
      return Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    }

    expect(
      await linksFor({ Apps: ['read'], Members: ['read'] }, { Integrations: ['read'] })
    ).toEqual(['/acme/apps', '/acme/access/members', '/acme/integrations/syncs'])
    expect(await linksFor({ Members: ['read'] })).toEqual(['/acme/access/members'])
    expect(await linksFor({}, { Integrations: ['read'] })).toEqual(['/acme/integrations/syncs'])
    expect(await linksFor({})).toEqual([])
  })

  test('a hidden guide folds into one line, stays hidden in this browser, and comes back', async () => {
    mockQueries()

    await render()
    await act(async () => button('Hide guide')?.click())

    expect(card()).toBeNull()
    expect(container.querySelector('pre')).toBeNull()
    const row = container.querySelector('section[aria-label="Getting started"]')
    expect(row?.textContent).toContain('Getting started')
    expect(row?.textContent).toContain('Not set up yet')
    expect(localStorage.getItem('hideGettingStartedGuide')).toBe('true')

    await act(async () => button('Show guide')?.click())

    expect(card()).not.toBeNull()
    expect(localStorage.getItem('hideGettingStartedGuide')).toBeNull()
  })

  test('a guide hidden earlier opens folded, and says when Phase is set up', async () => {
    localStorage.setItem('hideGettingStartedGuide', 'true')
    mockQueries([agent({ lastSeenAt: '2026-12-10T09:00:00Z' })])

    await render()

    expect(card()).toBeNull()
    const row = container.querySelector('section[aria-label="Getting started"]')
    expect(row?.textContent).toContain('Phase is set up')
  })
})

describe('Markdown shown as it is written', () => {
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

  const render = async (source: string) =>
    act(async () => root.render(<MarkdownSource source={source} />))

  const SOURCE = [
    '# A title',
    '',
    'Plain words, **bold ones** and `a command --flag`.',
    '1. **First.** See https://docs.phase.dev/cli/install.md',
    '   - nested: `curl -fsSL https://pkg.phase.dev/install.sh | sh`',
    'A lone * star, a lone ` tick and 2 * 3 stay as they are.',
  ].join('\n')

  test('every character of the source is on the page, in order, and nothing else', async () => {
    await render(SOURCE)

    expect(container.querySelector('pre')?.textContent).toBe(SOURCE)
  })

  test('nothing is rendered: no heading, list, link or bold element', async () => {
    await render(SOURCE)

    expect(container.querySelector('h1, h2, ol, ul, li, a, strong, b, code')).toBeNull()
  })

  const tinted = (className: string) =>
    Array.from(container.querySelectorAll('span'))
      .filter((span) => span.className.includes(className))
      .map((span) => span.textContent)

  test('a heading, bold words, commands, list markers and links are each tinted', async () => {
    await render(SOURCE)

    expect(tinted('font-semibold')).toEqual(['A title', 'bold ones', 'First.'])
    expect(tinted('text-emerald-800')).toEqual([
      'a command --flag',
      'curl -fsSL https://pkg.phase.dev/install.sh | sh',
    ])
    expect(tinted('text-emerald-700')).toEqual(['1.', '-'])
    // A link inside a command belongs to the command.
    expect(tinted('text-sky-700')).toEqual(['https://docs.phase.dev/cli/install.md'])
  })

  test('a selection copied by hand is the source text, not one line break per block more', async () => {
    await render(SOURCE)

    const pre = container.querySelector('pre') as HTMLPreElement
    const range = document.createRange()
    range.selectNodeContents(pre)
    const selection = window.getSelection() as Selection
    selection.removeAllRanges()
    selection.addRange(range)

    const setData = jest.fn()
    const copy = new Event('copy', { bubbles: true, cancelable: true })
    Object.assign(copy, { clipboardData: { setData } })
    await act(async () => {
      pre.dispatchEvent(copy)
    })

    expect(setData).toHaveBeenCalledWith('text/plain', SOURCE)
    expect(copy.defaultPrevented).toBe(true)
    selection.removeAllRanges()
  })

  test('a selection that reaches outside is left to the browser', async () => {
    await render(SOURCE)

    const outside = document.createElement('p')
    outside.textContent = 'outside'
    document.body.appendChild(outside)
    const pre = container.querySelector('pre') as HTMLPreElement
    const range = document.createRange()
    range.setStart(pre, 0)
    range.setEnd(outside, 1)
    const selection = window.getSelection() as Selection
    selection.removeAllRanges()
    selection.addRange(range)

    const setData = jest.fn()
    const copy = new Event('copy', { bubbles: true, cancelable: true })
    Object.assign(copy, { clipboardData: { setData } })
    await act(async () => {
      pre.dispatchEvent(copy)
    })

    expect(setData).not.toHaveBeenCalled()
    expect(copy.defaultPrevented).toBe(false)
    selection.removeAllRanges()
    outside.remove()
  })

  test('a wrapped list line hangs under its own text', async () => {
    await render(SOURCE)

    const lines = Array.from(container.querySelectorAll('pre > span')) as HTMLElement[]
    expect(lines).toHaveLength(6)
    expect(lines[0].style.paddingLeft).toBe('')
    expect(lines[3].style.paddingLeft).toBe('3ch')
    expect(lines[3].style.textIndent).toBe('-3ch')
    expect(lines[4].style.paddingLeft).toBe('5ch')
    expect(lines[4].style.textIndent).toBe('-5ch')
  })
})
