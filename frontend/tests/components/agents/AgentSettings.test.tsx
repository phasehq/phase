import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AgentSettings } from '@/components/agents/AgentSettings'
import { CREDENTIAL_FORMATS } from '@/utils/agents/credentialFormats'
import { FORMAT_CANARY, FORMAT_CANARY_TRY } from '@/utils/agents/tryPrompts'
import { translatePage } from '@/tests/helpers/pageTranslation'

jest.mock('@/components/agents/AgentDialogs', () => ({
  AgentHarnessDialog: () => null,
  AgentNameField: ({ agent }: { agent: { name: string } }) => <span>{agent.name}</span>,
  ConfirmAgentAction: ({ title, description, actionLabel, danger, onConfirm }: any) => (
    <div data-confirm={title} data-danger={String(danger)}>
      <p>{description}</p>
      <button type="button" onClick={() => onConfirm()}>
        {actionLabel}
      </button>
    </div>
  ),
  DeleteAgentDialog: () => null,
}))
jest.mock('@/components/common/CopyButton', () => ({
  __esModule: true,
  default: ({ value, children }: { value: string; children?: React.ReactNode }) => (
    <button type="button" data-copies={value}>
      {children}
    </button>
  ),
}))
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('AgentSettings', () => {
  let container: HTMLDivElement
  let root: Root
  const onToggleFormats = jest.fn()
  const onEnableServerKeys = jest.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const render = async (props: Partial<React.ComponentProps<typeof AgentSettings>> = {}) => {
    await act(async () => {
      root.render(
        <AgentSettings
          agent={{ id: 'agent-1', name: 'Deploy bot', harnessType: 'claude_code' }}
          active
          canUpdate
          canDelete={false}
          canEnableServerKeys={false}
          updating={false}
          logsHref="/acme/agents/agent-1/logs"
          onToggleStatus={jest.fn()}
          onToggleFormats={onToggleFormats}
          onEnableServerKeys={onEnableServerKeys}
          onDeleted={jest.fn()}
          {...props}
        />
      )
    })
  }

  const section = () =>
    container.querySelector<HTMLElement>('section[aria-label="Leak protection"]')!
  const formatsSwitch = () => section().querySelector<HTMLButtonElement>('button[role="switch"]')!

  test('secrets stored in Phase are always looked for; known credential formats start off', async () => {
    await render()

    expect(section().textContent).toContain(
      'Secrets stored in PhasePhase keeps an inventory of the secrets the Phase CLI fetches'
    )
    expect(section().textContent).toContain("Phase's own tokens are always replaced too.")
    const docs = section().querySelector<HTMLAnchorElement>('a[target="_blank"]')!
    expect(docs.getAttribute('href')).toBe('https://docs.phase.dev/cli/ai#which-values-phase-knows')
    expect(section().textContent).toContain('Always on')
    // What is looked for, and what is left alone, is spelled out.
    expect(section().textContent).toContain('Secret typesSecretSealedDynamic')
    expect(section().textContent).toContain('Value length12 characters or more, up to 64 KB.')
    expect(section().textContent).toContain('Not replacedConfig values, values shorter than 12')
    // One switch only: nothing turns the secrets stored in Phase off.
    expect(section().querySelectorAll('button[role="switch"]')).toHaveLength(1)
    expect(formatsSwitch().textContent).toBe('Known credential formats')
    expect(formatsSwitch().getAttribute('aria-checked')).toBe('false')
  })

  test('the switch shows what the Agent has, and asks for the other', async () => {
    await render({
      agent: {
        id: 'agent-1',
        name: 'Deploy bot',
        harnessType: 'claude_code',
        detectCredentialFormats: true,
      },
    })
    expect(formatsSwitch().getAttribute('aria-checked')).toBe('true')

    await act(async () => formatsSwitch().click())
    expect(onToggleFormats).toHaveBeenCalledTimes(1)
  })

  test('a member who cannot update the Agent sees the switch and cannot move it', async () => {
    await render({ canUpdate: false })

    expect(formatsSwitch().disabled).toBe(true)
    await act(async () => formatsSwitch().click())
    expect(onToggleFormats).not.toHaveBeenCalled()
  })

  test('lists every format, and a value to check the switch with', async () => {
    await render()

    for (const name of CREDENTIAL_FORMATS.flatMap(({ formats }) => formats))
      expect(section().textContent).toContain(name)
    expect(section().querySelector('[data-copies]')!.getAttribute('data-copies')).toBe(
      FORMAT_CANARY_TRY.prompt
    )
    expect(FORMAT_CANARY_TRY.prompt).toContain(FORMAT_CANARY)
    // Never what the value is replaced with: a model told that could answer it unread.
    expect(section().textContent).not.toContain('phase_formats_working')
    expect(section().querySelector('a[href="/acme/agents/agent-1/logs"]')).not.toBeNull()
  })

  describe('Encryption', () => {
    const base = { id: 'agent-1', name: 'Deploy bot', harnessType: 'claude_code' }
    const held = { ...base, serverSideKeyManagementEnabled: false, wrappedKeyring: 'ph:v1:mine' }
    const encryption = () =>
      container.querySelector<HTMLElement>('section[aria-label="Encryption"]')!
    const turnOn = () => encryption().querySelector<HTMLElement>('[data-confirm]')

    test('an Agent whose key the server does not hold is end-to-end encrypted, and says what that covers', async () => {
      await render({ agent: held })

      expect(encryption().textContent).toContain('End-to-end encrypted')
      expect(encryption().textContent).toContain(
        "Phase's servers do not hold this Agent's key. Its tokens are made in the browser, and Phase's servers cannot read the secrets it uses from end-to-end encrypted apps."
      )
      expect(encryption().textContent).not.toContain('KMS')
      expect(encryption().textContent).not.toContain("hold a copy of this Agent's key")
      // Credentials of third-party Connections are kept by the server either way
      expect(encryption().textContent).toContain(
        'The credentials of the third-party Connections this Agent uses are encrypted on the server'
      )
    })

    test('an Agent whose key the server holds says so, with nothing to turn on or off', async () => {
      await render({
        agent: { ...base, serverSideKeyManagementEnabled: true, wrappedKeyring: 'ph:v1:mine' },
        canEnableServerKeys: true,
      })

      expect(encryption().textContent).toContain('Server-side key management')
      expect(encryption().textContent).toContain(
        "Phase's servers hold a copy of this Agent's key. They can make its tokens and read what the Agent can read."
      )
      expect(encryption().textContent).not.toContain('End-to-end encrypted')
      expect(encryption().textContent).toContain(
        'The credentials of the third-party Connections this Agent uses are encrypted on the server'
      )
      expect(turnOn()).toBeNull()
      expect(encryption().querySelector('button')).toBeNull()
    })

    test('an owner or admin who holds the key can turn server-side key management on, after being told what it means', async () => {
      await render({ agent: held, canEnableServerKeys: true })

      expect(encryption().textContent).toContain(
        "Let Phase's servers keep a copy of this Agent's key, so that members who do not hold it can make its tokens too."
      )
      const confirm = turnOn()!
      expect(confirm.dataset.confirm).toBe('Turn on server-side key management')
      expect(confirm.querySelector('p')!.textContent).toBe(
        "Phase's servers will hold this Agent's key and can read what the Agent can read. This cannot be turned off yet."
      )
      // Not a deletion, so not a red button
      expect(confirm.dataset.danger).toBe('false')
      expect(onEnableServerKeys).not.toHaveBeenCalled()

      await act(async () => confirm.querySelector('button')!.click())
      expect(onEnableServerKeys).toHaveBeenCalledTimes(1)
    })

    test('an owner or admin who does not hold the key is not offered it', async () => {
      await render({
        agent: { ...base, serverSideKeyManagementEnabled: false, wrappedKeyring: null },
        canEnableServerKeys: true,
      })

      expect(encryption().textContent).toContain('End-to-end encrypted')
      expect(turnOn()).toBeNull()
      expect(encryption().querySelector('button')).toBeNull()
    })

    test('any other member who holds the key and can update the Agent only sees the state', async () => {
      await render({ agent: held, canUpdate: true, canEnableServerKeys: false })

      expect(encryption().textContent).toContain('End-to-end encrypted')
      expect(encryption().textContent).not.toContain("Let Phase's servers keep a copy")
      expect(turnOn()).toBeNull()
      expect(encryption().querySelector('button')).toBeNull()
    })
  })

  // Translation replaces the label's text node, which a new harness's icon then can't go in before
  test('shows a changed harness on a page the browser has translated', async () => {
    await render()
    const harness = Array.from(container.querySelectorAll('dt')).find(
      (term) => term.textContent === 'Harness'
    )!.nextElementSibling!
    expect(harness.textContent).toBe('Claude Code')

    translatePage(document.body)
    await render({ agent: { id: 'agent-1', name: 'Deploy bot', harnessType: 'codex' } })

    expect(harness.textContent).toBe('Codex')
    expect(harness.querySelectorAll('svg')).toHaveLength(1)
  })
})
