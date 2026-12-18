import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useMutation } from '@apollo/client'
import _sodium from 'libsodium-wrappers-sumo'
import { toast } from 'react-toastify'
import { MintAgentTokenDialog } from '@/components/agents/AgentDialogs'
import { KeyringContext } from '@/contexts/keyringContext'
import { CreateAgentTokenOp, MintAgentTokenOp } from '@/graphql/mutations/agents/manageAgents.gql'
import { generateAgentName } from '@/utils/agents/names'
import { OrganisationKeyring, getUserKxPublicKey } from '@/utils/crypto'
import {
  AgentKeyring,
  newAgentKeyring,
  UNUSABLE_AGENT_KEY,
  wrapAgentKeyring,
} from '@/utils/crypto/agents'
import { translatePage } from '@/tests/helpers/pageTranslation'

jest.mock('@/graphql/mutations/agents/manageAgents.gql', () => ({
  CreateAgentTokenOp: Symbol('CreateAgentTokenOp'),
  MintAgentTokenOp: Symbol('MintAgentTokenOp'),
}))
jest.mock('@/hooks/useAgentKeys', () => ({
  useNewAgentKeys: () => jest.fn(),
  useAgentEnvironmentKeys: () => ({ wrapping: false }),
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
  useMutation: jest.fn(),
  useQuery: jest.fn(() => ({ data: undefined, loading: false })),
}))

jest.mock('@/utils/agents/names', () => ({
  generateAgentName: jest.fn(),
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
        size,
        dismissible = true,
      }: {
        children: React.ReactNode
        title: string
        dialogTitle?: React.ReactNode
        buttonContent?: React.ReactNode
        onClose?: () => void
        size?: string
        dismissible?: boolean
      },
      ref: React.ForwardedRef<{ closeModal: () => void; openModal: () => void }>
    ) {
      const [isOpen, setIsOpen] = ReactModule.useState(false)
      const close = () => {
        onClose?.()
        setIsOpen(false)
      }

      ReactModule.useImperativeHandle(ref, () => ({
        closeModal: close,
        openModal: () => setIsOpen(true),
      }))

      return (
        <div>
          {buttonContent ? (
            <button type="button" onClick={() => setIsOpen(true)}>
              {buttonContent}
            </button>
          ) : null}
          {isOpen ? (
            <div role="dialog" data-size={size} data-dismissible={String(dismissible)}>
              {dialogTitle || <h2>{title}</h2>}
              <button type="button" aria-label="Close dialog" onClick={close}>
                Close
              </button>
              {children}
            </div>
          ) : null}
        </div>
      )
    }),
  }
})
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('MintAgentTokenDialog', () => {
  let container: HTMLDivElement
  let root: Root
  let generateToken: jest.Mock
  let createToken: jest.Mock
  let resetMint: jest.Mock

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    generateToken = jest.fn().mockResolvedValue({
      data: { mintAgentToken: { minted: { fullToken: 'pss_agent:test' } } },
    })
    createToken = jest
      .fn()
      .mockResolvedValue({ data: { createAgentToken: { token: { id: 'token-1' } } } })
    resetMint = jest.fn()
    ;(useMutation as jest.Mock).mockImplementation((document) => {
      if (document === MintAgentTokenOp)
        return [generateToken, { loading: false, reset: resetMint }]
      if (document === CreateAgentTokenOp) return [createToken, { loading: false }]
      throw new Error('Unexpected mutation in GenerateAgentTokenDialog test')
    })
    ;(generateAgentName as jest.Mock)
      .mockReset()
      .mockReturnValueOnce('steady-cobalt-forest')
      .mockReturnValue('fresh-amber-signal')
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  // An Agent whose key the server holds, as every test below that is not about keys uses
  const renderDialog = async (
    harnessType = 'codex',
    custody: {
      identityKey?: string
      wrappedKeyring?: string | null
      serverSideKeyManagementEnabled?: boolean
    } = {
      serverSideKeyManagementEnabled: true,
    },
    keyring: OrganisationKeyring | null = null
  ) => {
    await act(async () => {
      root.render(
        <KeyringContext.Provider value={{ keyring, setKeyring: () => {} }}>
          <MintAgentTokenDialog
            agentId="agent-1"
            workflows={[{ id: 'workflow-1', name: 'Default' }]}
            harnessType={harnessType}
            {...custody}
          />
        </KeyringContext.Provider>
      )
    })
  }

  const openDialog = async () => {
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button')!.click()
    })
  }

  test('uses generate language, places the safety subtitle in the heading, and preserves a draft', async () => {
    await renderDialog()
    await openDialog()

    expect(container.textContent).toContain('Generate agent token')
    expect(container.textContent).not.toContain('Mint token')
    const safetySubtitle = Array.from(container.querySelectorAll('p')).find((element) =>
      element.textContent?.includes('Agent tokens only authorize the Phase AI runtime')
    )!
    const nameInput = container.querySelector<HTMLInputElement>('#token-name')!
    expect(safetySubtitle.querySelector('svg')).toBeNull()
    // A granted app Connection does let the token read that app's secrets.
    expect(safetySubtitle.textContent).not.toContain('cannot read')
    expect(safetySubtitle.textContent).toContain('only through an app Connection granted')
    expect(
      safetySubtitle.compareDocumentPosition(nameInput) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    const setValue = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )!.set!
    await act(async () => {
      setValue.call(nameInput, 'my-token-draft')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click()
    })
    await openDialog()

    expect(container.querySelector<HTMLInputElement>('#token-name')?.value).toBe('my-token-draft')
    expect(generateAgentName).toHaveBeenCalledTimes(1)
  })

  test('generates a new default only after completing a token', async () => {
    await renderDialog()
    await openDialog()

    await act(async () => {
      container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(generateToken).toHaveBeenCalledWith({
      variables: {
        agentId: 'agent-1',
        workflowId: 'workflow-1',
        name: 'steady-cobalt-forest',
        expiresAt: null,
      },
      refetchQueries: ['GetAgentDetail'],
    })
    expect(container.textContent).toContain('Install the Phase skill for Codex')
    expect(container.textContent).toContain('phase ai enable --harness codex')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click()
    })
    // The revealed token does not stay in the mutation result after dismissal.
    expect(resetMint).toHaveBeenCalled()
    await openDialog()

    expect(container.querySelector<HTMLInputElement>('#token-name')?.value).toBe(
      'fresh-amber-signal'
    )
    expect(generateAgentName).toHaveBeenCalledTimes(2)
  })

  test('a harness the CLI has no flag for gets the command without one, whatever it is called', async () => {
    await renderDialog('constructor')
    await openDialog()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.textContent).toContain('phase ai enable')
    expect(container.textContent).not.toContain('--harness')
  })

  test('does not offer past dates for a custom expiry', async () => {
    await renderDialog()
    await openDialog()
    const expiry = container.querySelector<HTMLElement>('[role="radiogroup"]')!
    expect(expiry.textContent).toContain('Expires')
    const custom = Array.from(expiry.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (button) => /custom/i.test(button.textContent || '')
    )!
    expect(custom.getAttribute('aria-checked')).toBe('false')
    await act(async () => custom.click())
    expect(custom.getAttribute('aria-checked')).toBe('true')

    const date = container.querySelector<HTMLInputElement>(
      'input[aria-label="Custom expiry date"]'
    )!
    expect(date.min).toBe(new Date().toLocaleDateString('en-CA'))
  })

  // Translation replaces each label's text node, which the option's icon then can't be swapped in before
  test('picks another expiry on a page the browser has translated', async () => {
    await renderDialog()
    await openDialog()
    const options = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')
      )
    const custom = options().find((button) => /custom/i.test(button.textContent || ''))!

    translatePage(document.body)
    await act(async () => custom.click())

    expect(custom.getAttribute('aria-checked')).toBe('true')
    expect(options().map((option) => option.querySelectorAll('svg').length)).toEqual(
      options().map(() => 1)
    )
  })

  test('matches the Create Agent dialog width', async () => {
    await renderDialog()
    await openDialog()

    expect(container.querySelector<HTMLElement>('[role="dialog"]')!.dataset.size).toBe('md')
  })

  describe('where the token is made', () => {
    let member: OrganisationKeyring
    let agent: AgentKeyring
    let copy: string

    beforeAll(async () => {
      await _sodium.ready
      const signing = _sodium.crypto_sign_keypair()
      member = {
        publicKey: _sodium.to_hex(signing.publicKey),
        privateKey: _sodium.to_hex(signing.privateKey),
        symmetricKey: '00'.repeat(32),
      }
      agent = await newAgentKeyring()
      copy = await wrapAgentKeyring(agent, member.publicKey)
    })

    const submit = async () => {
      await openDialog()
      await act(async () => {
        container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click()
        for (let turn = 0; turn < 20; turn += 1)
          await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
    const shownToken = () => container.querySelector('code.select-all')?.textContent ?? null
    const generate = () => container.querySelector<HTMLButtonElement>('form button[type="submit"]')!

    test('a member who holds the key makes it in the browser, and only its digest is sent', async () => {
      await renderDialog('codex', { identityKey: agent.publicKey, wrappedKeyring: copy }, member)
      await submit()

      expect(generateToken).not.toHaveBeenCalled()
      expect(createToken).toHaveBeenCalledTimes(1)
      const { variables, refetchQueries } = createToken.mock.calls[0][0]
      expect(refetchQueries).toEqual(['GetAgentDetail'])
      expect(Object.keys(variables).sort()).toEqual([
        'agentId',
        'expiresAt',
        'identityKey',
        'name',
        'tokenDigest',
        'workflowId',
        'wrappedKeyShare',
      ])
      expect(variables).toMatchObject({
        agentId: 'agent-1',
        workflowId: 'workflow-1',
        name: 'steady-cobalt-forest',
        expiresAt: null,
        identityKey: await getUserKxPublicKey(agent.publicKey),
      })

      // The token on screen is the one made here, for this Agent's key
      const token = shownToken()!
      const [prefix, version, value, identityKey, share, wrapKey] = token.split(':')
      expect([prefix, version]).toEqual(['pss_agent', 'v1'])
      expect(identityKey).toBe(variables.identityKey)
      expect(variables.tokenDigest).toBe(
        _sodium.to_hex(_sodium.crypto_generichash(32, _sodium.from_string(value), null))
      )
      // Neither the token nor what unwraps its key share leaves the browser
      const sent = JSON.stringify(variables)
      for (const secret of [value, share, wrapKey]) expect(sent).not.toContain(secret)
    })

    test('the server makes it when it holds the key and the member does not', async () => {
      await renderDialog('codex', { serverSideKeyManagementEnabled: true }, member)
      await submit()

      expect(createToken).not.toHaveBeenCalled()
      expect(generateToken).toHaveBeenCalledTimes(1)
      expect(shownToken()).toBe('pss_agent:test')
    })

    test('the browser comes first when the member and the server both hold the key', async () => {
      await renderDialog(
        'codex',
        {
          identityKey: agent.publicKey,
          wrappedKeyring: copy,
          serverSideKeyManagementEnabled: true,
        },
        member
      )
      await submit()

      expect(createToken).toHaveBeenCalledTimes(1)
      expect(generateToken).not.toHaveBeenCalled()
      expect(shownToken()).toMatch(/^pss_agent:v1:/)
    })

    test('with the keyring locked, the server makes it if it holds the key', async () => {
      await renderDialog(
        'codex',
        {
          identityKey: agent.publicKey,
          wrappedKeyring: copy,
          serverSideKeyManagementEnabled: true,
        },
        null
      )
      await submit()

      expect(createToken).not.toHaveBeenCalled()
      expect(generateToken).toHaveBeenCalledTimes(1)
    })

    test('a member who does not hold the key is told so, and cannot generate one', async () => {
      await renderDialog(
        'codex',
        { wrappedKeyring: null, serverSideKeyManagementEnabled: false },
        member
      )
      await openDialog()

      expect(container.textContent).toContain(
        "You do not hold this Agent's key, so you cannot generate a token for it."
      )
      expect(generate().disabled).toBe(true)
      await act(async () => {
        container
          .querySelector('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        await Promise.resolve()
      })
      expect(createToken).not.toHaveBeenCalled()
      expect(generateToken).not.toHaveBeenCalled()
      expect(shownToken()).toBeNull()
    })

    test('a member who can generate one is told nothing about the key', async () => {
      await renderDialog('codex', { identityKey: agent.publicKey, wrappedKeyring: copy }, member)
      await openDialog()

      expect(container.textContent).not.toContain('You do not hold')
      expect(generate().disabled).toBe(false)
    })

    test('a held key with the keyring locked asks for the keyring, and makes nothing', async () => {
      await renderDialog('codex', { identityKey: agent.publicKey, wrappedKeyring: copy }, null)
      await submit()

      expect(createToken).not.toHaveBeenCalled()
      expect(generateToken).not.toHaveBeenCalled()
      expect(toast.error).toHaveBeenCalledWith('Unlock your keyring to continue.')
      expect(shownToken()).toBeNull()
    })

    test('a token the server did not record is not shown', async () => {
      createToken.mockResolvedValue({ data: { createAgentToken: null } })
      await renderDialog('codex', { identityKey: agent.publicKey, wrappedKeyring: copy }, member)
      await submit()

      expect(shownToken()).toBeNull()
      expect(toast.error).toHaveBeenCalledWith('The token was not returned')
      expect(toast.success).not.toHaveBeenCalled()
    })

    test('a token the server refused is not shown', async () => {
      createToken.mockRejectedValue(new Error('Invalid Agent token material'))
      await renderDialog('codex', { identityKey: agent.publicKey, wrappedKeyring: copy }, member)
      await submit()

      expect(shownToken()).toBeNull()
      expect(toast.error).toHaveBeenCalledWith('Invalid Agent token material')
    })

    test("a copy that is another Agent's key makes nothing in the browser", async () => {
      const other = await newAgentKeyring()
      await renderDialog('codex', { identityKey: other.publicKey, wrappedKeyring: copy }, member)
      await submit()

      expect(createToken).not.toHaveBeenCalled()
      expect(generateToken).not.toHaveBeenCalled()
      expect(shownToken()).toBeNull()
      expect(toast.error).toHaveBeenCalledWith(UNUSABLE_AGENT_KEY)
    })

    test('the server makes it when the copy cannot be used and it holds the key', async () => {
      const other = await newAgentKeyring()
      await renderDialog(
        'codex',
        {
          identityKey: other.publicKey,
          wrappedKeyring: copy,
          serverSideKeyManagementEnabled: true,
        },
        member
      )
      await submit()

      expect(createToken).not.toHaveBeenCalled()
      expect(generateToken).toHaveBeenCalledTimes(1)
    })

    test("a copy of the key that is not the member's makes nothing", async () => {
      const stranger = _sodium.crypto_sign_keypair()
      await renderDialog(
        'codex',
        { identityKey: agent.publicKey, wrappedKeyring: copy },
        {
          publicKey: _sodium.to_hex(stranger.publicKey),
          privateKey: _sodium.to_hex(stranger.privateKey),
          symmetricKey: '00'.repeat(32),
        }
      )
      await submit()

      expect(createToken).not.toHaveBeenCalled()
      expect(shownToken()).toBeNull()
      expect(toast.error).toHaveBeenCalledWith('The operation could not be completed')
    })
  })

  test('keeps the token on screen until it is copied', async () => {
    await renderDialog()
    await openDialog()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]')
    const done = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'Done'
      )!

    expect(done().disabled).toBe(true)
    expect(dialog()!.dataset.dismissible).toBe('false')
    expect(container.textContent).toContain('Copy the token to finish.')

    // Selecting the token and copying it counts, as well as the Copy button
    await act(async () => {
      container
        .querySelector('code.select-all')!
        .dispatchEvent(new Event('copy', { bubbles: true }))
    })

    expect(done().disabled).toBe(false)
    expect(dialog()!.dataset.dismissible).toBe('true')
    await act(async () => done().click())
    expect(dialog()).toBeNull()
  })
})
