import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useMutation, useQuery } from '@apollo/client'
import _sodium from 'libsodium-wrappers-sumo'
import { toast } from 'react-toastify'
import { agentHarnessMeta } from '@/components/agents/AgentBrandIcons'
import { WebAuthApproval } from '@/components/webauth/WebAuthApproval'
import { KeyringContext } from '@/contexts/keyringContext'
import { setDeviceKey, setMemberDeviceKey } from '@/utils/localStorage'
import { organisationContext } from '@/contexts/organisationContext'
import {
  OrganisationKeyring,
  decryptAsymmetric,
  encryptAsymmetric,
  getUserKxPublicKey,
} from '@/utils/crypto'
import { AgentKeyring, newAgentKeyring, wrapAgentKeyring } from '@/utils/crypto/agents'
import { WebAuthSealedField, verificationCode } from '@/utils/webAuthV2'
import { LoginKeyPair, newLoginKeyPair, openSealedForLogin } from '../../helpers/webAuthXWing'

jest.mock('@/graphql/mutations/agents/manageAgents.gql', () => ({
  CreateAgentTokenOp: 'CreateAgentTokenOp',
  MintAgentTokenOp: 'MintAgentTokenOp',
  RevokeAgentTokenOp: 'RevokeAgentTokenOp',
}))
jest.mock('@/graphql/mutations/service-accounts/createServerSideServiceAccountToken.gql', () => ({
  CreateServerSideSAToken: 'CreateServerSideSAToken',
}))
jest.mock('@/graphql/mutations/service-accounts/createServiceAccountToken.gql', () => ({
  CreateSAToken: 'CreateSAToken',
}))
jest.mock('@/graphql/mutations/service-accounts/deleteServiceAccountToken.gql', () => ({
  DeleteServiceAccountTokenOp: 'DeleteServiceAccountTokenOp',
}))
jest.mock('@/graphql/mutations/users/createUserToken.gql', () => ({
  CreateNewUserToken: 'CreateNewUserToken',
}))
jest.mock('@/graphql/mutations/users/deleteUserToken.gql', () => ({
  RevokeUserToken: 'RevokeUserToken',
}))
jest.mock('@/graphql/mutations/webauth/denyWebAuthSession.gql', () => ({
  DenyWebAuthSessionOp: 'DenyWebAuthSessionOp',
}))
jest.mock('@/graphql/mutations/webauth/submitWebAuthToken.gql', () => ({
  SubmitWebAuthTokenOp: 'SubmitWebAuthTokenOp',
}))
jest.mock('@/graphql/queries/agents/getAgents.gql', () => ({ GetAgents: 'GetAgents' }))
jest.mock('@/graphql/queries/webauth/getWebAuthServiceAccounts.gql', () => ({
  GetWebAuthServiceAccounts: 'GetWebAuthServiceAccounts',
}))
// What the service account key helpers import and this page does not use
jest.mock('@/apollo/client', () => ({ graphQlClient: {} }))
jest.mock('@/graphql/queries/service-accounts/getServiceAccounts.gql', () => ({}))
jest.mock('@/graphql/queries/service-accounts/getServiceAccountHandlers.gql', () => ({}))
jest.mock('@/graphql/mutations/service-accounts/updateHandlerKeys.gql', () => ({}))
jest.mock('@/graphql/queries/syncing/getServerKey.gql', () => ({}))

jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useMutation: jest.fn(),
  useQuery: jest.fn(),
}))
const mockPush = jest.fn()
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock('react-toastify', () => ({
  toast: { error: jest.fn(), warning: jest.fn(), success: jest.fn() },
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest.requireActual<typeof React>('react').createContext({
    activeOrganisation: null,
    organisations: null,
    setActiveOrganisation: () => {},
    loading: false,
  }),
}))
jest.mock('@/contexts/keyringContext', () => ({
  KeyringContext: jest
    .requireActual<typeof React>('react')
    .createContext({ keyring: null, setKeyring: () => {} }),
}))
const mockUser = {
  current: {
    authMethod: 'password',
    authSsoOrgId: null as string | null,
    userId: undefined as string | undefined,
  },
}
jest.mock('@/contexts/userContext', () => ({
  useUser: () => ({ user: mockUser.current }),
  useSession: () => ({ data: { user: { email: 'nimish@example.com', name: 'Nimish' } } }),
}))
jest.mock('@/components/auth/UnlockKeyringDialog', () => ({
  __esModule: true,
  default: ({ organisation }: { organisation: { id: string } }) => (
    <div data-testid="unlock-keyring" data-organisation={organisation.id} />
  ),
}))
// The real dialog is tested by itself. This one shows what it was given and, when its control
// is pressed, answers as the dialog does once an Agent has been made.
jest.mock('@/components/agents/AgentDialogs', () => ({
  CreateAgentDialog: ({
    children,
    onCreated,
    organisationId,
    setupSteps,
    initialHarness,
    upsell,
  }: any) => (
    <span
      data-testid="create-agent"
      data-organisation={organisationId}
      data-setup-steps={String(setupSteps)}
      data-upsell={String(upsell)}
      data-harness={initialHarness}
    >
      {children(() => onCreated('agent-new', 'wf-new'))}
    </span>
  ),
}))
jest.mock('@/components/common/Avatar', () => ({
  Avatar: ({ user, serviceAccount }: any) => (
    <span data-testid="avatar" data-email={user?.email} data-account={serviceAccount?.name} />
  ),
}))
jest.mock('@/components/users/RoleLabel', () => ({
  RoleLabel: ({ role }: { role: { name: string } }) => <span>{role.name}</span>,
}))
// The real one is a listbox that opens on pointer events. A plain select carries the same value,
// and each option's mark is set beside it, since an <option> holds text only.
jest.mock('@/components/agents/AgentSelect', () => ({
  AgentSelect: ({ id, value, onChange, options, disabled, placeholder }: any) => (
    <>
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{placeholder}</option>
        {options.map((option: any) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      {options.map((option: any) =>
        option.icon ? (
          <span key={option.value} data-option-mark={`${id}:${option.value}`}>
            {option.icon}
          </span>
        ) : null
      )}
    </>
  ),
}))
// The real one is a combobox with its list in a portal, tested by itself. A plain select
// carries the same value; each option's mark, detail, note and link are set beside it.
jest.mock('@/components/webauth/WebAuthPicker', () => ({
  WebAuthPicker: ({ id, value, onChange, options, disabled, placeholder, heading }: any) => (
    <>
      <select
        id={id}
        value={value}
        disabled={disabled}
        data-heading={heading}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{placeholder}</option>
        {options.map((option: any) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.name}
          </option>
        ))}
      </select>
      {options.map((option: any) => (
        <span
          key={option.value}
          data-option-mark={`${id}:${option.value}`}
          data-href={option.href}
          data-note={option.note}
        >
          {option.icon}
          <span data-option-detail="">{option.detail}</span>
        </span>
      ))}
    </>
  ),
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const SESSION_ID = 'Zk3vN0qXh2s8Jc4LwP1tQg'
const DAY = 86400
const EXPIRY_KEY = 'phaseWebAuthExpiry'

const permissions = (agentTokens = true) =>
  JSON.stringify({
    permissions: { Agents: ['read'] },
    app_permissions: {},
    agent_permissions: { AgentTokens: agentTokens ? ['create'] : [] },
    global_access: false,
  })

const organisation = (extra: Record<string, unknown> = {}): any => ({
  id: 'org-1',
  name: 'acme',
  memberId: 'member-1',
  keyring: 'wrapped-keyring',
  role: { name: 'Developer', description: '', color: '', permissions: permissions() },
  requireSso: false,
  memberScimManaged: false,
  deletedAt: null,
  ssoProviders: [],
  ...extra,
})

// The key the CLI opened the request with. The link carries its hash.
let sessionPublicKey = ''
const pendingSession = (extra: Record<string, unknown> = {}): any => ({
  id: SESSION_ID,
  publicKey: sessionPublicKey,
  requestedType: null,
  tokenName: 'nimish@Nimishs-MacBook-Pro',
  requestedLifetime: null,
  ipAddress: '203.0.113.7',
  sameAddress: true,
  status: 'pending',
  createdAt: '2026-12-09T12:00:00Z',
  expiresAt: '2026-12-09T12:10:00Z',
  client: {
    cliVersion: '2.5.0',
    os: 'macOS',
    osVersion: '27.2.1',
    kind: 'laptop',
    model: 'MacBook Pro',
    chip: 'Apple M3 Max',
    hostname: 'Nimishs-MacBook-Pro.local',
    user: 'nimish',
    terminal: 'iTerm',
    aiTool: '',
    ssh: false,
    container: false,
    ci: false,
  },
  device: {
    name: "Nimish's MacBook Pro",
    keyKind: 'secure_enclave',
    fingerprint: '0123456789abcdef',
  },
  ...extra,
})

const refusal = (message: string, code?: string) => ({
  graphQLErrors: [{ message, extensions: code ? { code } : {} }],
  networkError: null,
})

describe('the CLI login approval form', () => {
  let container: HTMLDivElement
  let root: Root
  // The CLI's one-time key pair. The hash of its public half is the key in the link.
  let cli: LoginKeyPair
  let userKeyring: OrganisationKeyring
  let mutations: Record<string, jest.Mock>
  let queries: Record<string, unknown>
  let recheck: jest.Mock
  let onEnded: jest.Mock
  let onDone: jest.Mock
  let onSignedOut: jest.Mock
  let setActiveOrganisation: jest.Mock

  beforeAll(async () => {
    await _sodium.ready
    cli = await newLoginKeyPair()
    sessionPublicKey = cli.publicKey
    const signing = _sodium.crypto_sign_keypair()
    userKeyring = {
      publicKey: _sodium.to_hex(signing.publicKey),
      privateKey: _sodium.to_hex(signing.privateKey),
      symmetricKey: '00'.repeat(32),
    }
  })

  beforeEach(() => {
    localStorage.clear()
    mockUser.current = { authMethod: 'password', authSsoOrgId: null, userId: undefined }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    mutations = {
      CreateNewUserToken: jest
        .fn()
        .mockResolvedValue({ data: { createUserToken: { ok: true, userToken: { id: 'pat-1' } } } }),
      CreateSAToken: jest
        .fn()
        .mockResolvedValue({ data: { createServiceAccountToken: { token: { id: 'sat-1' } } } }),
      CreateServerSideSAToken: jest.fn().mockResolvedValue({
        data: {
          createServerSideServiceAccountToken: {
            tokenString: 'pss_service:v2:server-made',
            token: { id: 'sat-2' },
          },
        },
      }),
      MintAgentTokenOp: jest.fn().mockResolvedValue({
        data: {
          mintAgentToken: { minted: { fullToken: 'pss_agent:v1:minted', token: { id: 'agt-1' } } },
        },
      }),
      CreateAgentTokenOp: jest
        .fn()
        .mockResolvedValue({ data: { createAgentToken: { token: { id: 'agt-2' } } } }),
      RevokeUserToken: jest.fn().mockResolvedValue({ data: { deleteUserToken: { ok: true } } }),
      DeleteServiceAccountTokenOp: jest
        .fn()
        .mockResolvedValue({ data: { deleteServiceAccountToken: { ok: true } } }),
      RevokeAgentTokenOp: jest.fn().mockResolvedValue({ data: {} }),
      SubmitWebAuthTokenOp: jest
        .fn()
        .mockResolvedValue({ data: { submitWebAuthToken: { ok: true } } }),
      DenyWebAuthSessionOp: jest
        .fn()
        .mockResolvedValue({ data: { denyWebAuthSession: { ok: true } } }),
    }
    queries = {
      GetWebAuthServiceAccounts: { serviceAccounts: [] },
      GetAgents: { agents: [] },
    }
    ;(useMutation as jest.Mock).mockImplementation((document: string) => [mutations[document], {}])
    ;(useQuery as jest.Mock).mockImplementation((document: string, options: any) =>
      options?.skip
        ? { data: undefined, loading: false }
        : { data: queries[document], loading: false }
    )

    recheck = jest.fn().mockResolvedValue('pending')
    onEnded = jest.fn()
    onDone = jest.fn()
    onSignedOut = jest.fn()
    setActiveOrganisation = jest.fn()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  type Mounted = {
    session?: any
    organisations?: any[]
    active?: any
    keyring?: OrganisationKeyring | null
    lastOrganisationId?: string | null
  }

  const mount = async ({
    session = pendingSession(),
    organisations = [organisation()],
    active = organisations.length === 1 ? organisations[0] : null,
    keyring = userKeyring,
    lastOrganisationId = null,
  }: Mounted = {}) => {
    await act(async () => {
      root.render(
        <organisationContext.Provider
          value={{
            activeOrganisation: active,
            organisations,
            setActiveOrganisation,
            loading: false,
          }}
        >
          <KeyringContext.Provider value={{ keyring, setKeyring: () => {} }}>
            <WebAuthApproval
              link={{ sessionId: SESSION_ID, linkKey: cli.linkKey }}
              session={session}
              lastOrganisationId={lastOrganisationId}
              organisations={organisations}
              recheck={recheck}
              onEnded={onEnded}
              onDone={onDone}
              onSignedOut={onSignedOut}
            />
          </KeyringContext.Provider>
        </organisationContext.Provider>
      )
      await Promise.resolve()
    })
  }

  const text = () => container.textContent ?? ''
  const byId = <T extends HTMLElement>(id: string) => container.querySelector<T>(`#${id}`)
  const button = (label: string) =>
    Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === label
    ) as HTMLButtonElement
  const radio = (label: string) =>
    Array.from(container.querySelectorAll('[role="radio"]')).find((item) =>
      item.textContent?.includes(label)
    ) as HTMLElement
  const checked = (label: string) => radio(label).getAttribute('aria-checked') === 'true'
  const link = (label: string) =>
    Array.from(container.querySelectorAll('a')).find((item) => item.textContent?.includes(label))
  // An icon is told apart by the first shape it draws
  const firstPath = (markup: string) => /\sd="([^"]+)"/.exec(markup)?.[1] ?? null
  const markPath = async (harness: string) => {
    const { Icon } = agentHarnessMeta(harness)
    const holder = document.createElement('div')
    const holderRoot = createRoot(holder)
    await act(async () => holderRoot.render(<Icon />))
    const path = firstPath(holder.innerHTML)
    await act(async () => holderRoot.unmount())
    return path
  }
  const kindMarks = (kind: string) =>
    Array.from(
      container.querySelectorAll(`[data-testid="webauth-kind-marks-${kind}"] svg`)
    ) as SVGElement[]
  const pinBox = () =>
    container.querySelector<HTMLButtonElement>(
      '[role="checkbox"][aria-label="Pin this token to this device (DPoP)"]'
    )
  const offlineBox = () =>
    container.querySelector<HTMLButtonElement>(
      '[role="checkbox"][aria-label="Enable offline access"]'
    )

  const settle = async () => {
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const click = async (element: HTMLElement) => {
    await act(async () => {
      element.click()
      await settle()
    })
  }
  const setValue = async (element: HTMLInputElement | HTMLSelectElement, value: string) => {
    const prototype =
      element instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
      element.dispatchEvent(
        new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true })
      )
    })
  }
  const approve = () => click(button('Approve'))

  const submitted = () => {
    expect(mutations.SubmitWebAuthTokenOp).toHaveBeenCalledTimes(1)
    const { variables } = mutations.SubmitWebAuthTokenOp.mock.calls[0][0]
    return { variables, payload: JSON.parse(variables.wrappedPayload) }
  }
  // The CLI's half: opens what the page sealed for one field of this request
  const open = (sealed: string, field: WebAuthSealedField = 'pss') =>
    openSealedForLogin(sealed, cli.privateKey, SESSION_ID, field)

  describe('what it shows', () => {
    test('the verification code, with nothing to tick', async () => {
      await mount()
      await act(settle)
      // Made from the request id too, as the CLI makes it
      expect(
        container.querySelector('[data-testid="webauth-verification-code"]')!.textContent
      ).toBe(await verificationCode({ sessionId: SESSION_ID, linkKey: cli.linkKey }))
      expect(text()).not.toContain('Check it matches your terminal.')
      expect(button('Approve').disabled).toBe(false)
    })

    test('the device the CLI is on', async () => {
      await mount()
      expect(text()).toContain("Nimish's MacBook Pro")
      expect(text()).toContain('MacBook Pro · Apple M3 Max · macOS 27.2.1')
      expect(text()).toContain('Secure Enclave key')
      expect(text()).toContain('203.0.113.7')
      // Of what the CLI says about itself, only the machine is shown
      expect(text()).not.toMatch(/iTerm|CLI version|Terminal|User|2\.5\.0/)
      // The same network is not remarked on
      expect(text()).not.toMatch(/Network|network/)
    })

    test('says nothing about the network the request came from', async () => {
      await mount({ session: pendingSession({ sameAddress: false }) })
      expect(text()).not.toMatch(/Network|network/)
    })

    test('the three ways to sign in, each with its line', async () => {
      await mount()
      expect(radio('Personal access token').textContent).toContain('Carries your own permissions')
      expect(radio('Service account').textContent).toContain('Scoped access to specific resources')
      expect(radio('Agent').textContent).toContain('For your AI coding harness')
    })

    test('each way to sign in has its own mark', async () => {
      await mount()
      // A personal access token is the user's own, so it carries their picture
      const person = container.querySelector('[data-testid="webauth-kind-marks-personal"]')!
      expect(person.querySelector('[data-testid="avatar"]')!.getAttribute('data-email')).toBe(
        'nimish@example.com'
      )
      expect(person.querySelector('svg')).toBeNull()
      expect(kindMarks('service_account')).toHaveLength(1)
      const [machine] = kindMarks('service_account')
      // An Agent shows the AI tools, and never the machine a service account has
      const tools = kindMarks('agent').map((mark) => firstPath(mark.outerHTML))
      expect(tools).toEqual([
        await markPath('claude_code'),
        await markPath('codex'),
        await markPath('opencode'),
      ])
      expect(tools).not.toContain(firstPath(machine.outerHTML))
      expect(
        Array.from(
          container.querySelectorAll('[data-testid="webauth-kind-marks-agent"] [title]')
        ).map((tile) => tile.getAttribute('title'))
      ).toEqual(['Claude Code', 'Codex', 'OpenCode'])
    })

    test('the marks sit inside the choice they describe', async () => {
      await mount()
      expect(
        radio('Personal access token').querySelector('[data-testid="webauth-kind-marks-personal"]')
      ).toBeTruthy()
      expect(radio('Service account').contains(kindMarks('service_account')[0])).toBe(true)
      expect(radio('Agent').contains(kindMarks('agent')[0])).toBe(true)
    })

    test('the title and the organisation are in the card, with one small terminal mark', async () => {
      await mount()
      const header = container.querySelector('form > header')!
      expect(header.querySelector('h1')!.textContent).toBe('CLI authentication')
      expect(container.querySelectorAll('h1')).toHaveLength(1)
      expect(header.querySelector('[data-testid="webauth-organisation"]')!.textContent).toBe('acme')
      // Nothing is left above the card
      expect(text()).not.toContain('CLI login')
      expect(text()).not.toContain('asking to sign in')
    })

    test('the account, for a personal access token', async () => {
      await mount()
      const account = container.querySelector('[data-testid="webauth-account"]')!
      expect(account.textContent).toBe('nimish@example.com')
      // The picture is on the choice above, not repeated here
      expect(account.querySelector('[data-testid="avatar"]')).toBeNull()
      // Nothing about who is signed in is left under the card
      expect(container.querySelector('[data-testid="webauth-signed-in"]')).toBeNull()
      expect(text()).not.toContain('Signed in as')
      // Signing out is in the user menu of the top bar
      expect(button('Sign out')).toBeUndefined()
    })

    test('the ways to sign in are listed Agent, service account, personal access token', async () => {
      await mount()
      const titles = Array.from(container.querySelectorAll('[role="radio"]')).map(
        (item) => item.textContent ?? ''
      )
      expect(titles).toHaveLength(3)
      expect(titles[0]).toContain('Agent')
      expect(titles[1]).toContain('Service account')
      expect(titles[2]).toContain('Personal access token')
    })

    test("the key's kind is in the pin box, not beside the device's name", async () => {
      await mount()
      const pin = container.querySelector('[data-testid="webauth-pin"]')!
      expect(pin.textContent).toContain('Secure Enclave key (reported by the CLI)')
      // The CLI's claim, so not shown in the colour of something checked
      const badge = Array.from(pin.querySelectorAll('span'))
        .filter((span) => span.textContent === 'Secure Enclave key (reported by the CLI)')
        .pop()!
      expect(badge.className).toContain('rounded-full')
      expect(badge.className).not.toMatch(/emerald|green/)
      expect(
        container.querySelector('section[aria-label="Device"] h2')!.parentElement!.textContent
      ).toBe("Nimish's MacBook Pro")
    })

    test('no password field', async () => {
      await mount()
      expect(container.querySelector('input[type="password"]')).toBeNull()
    })

    test('never the old or the avoided wording', async () => {
      await mount()
      expect(text()).not.toMatch(/\(Beta\)|propos/i)
    })
  })

  describe('what it opens on', () => {
    test('the personal access token when the CLI asked for nothing', async () => {
      await mount()
      expect(checked('Personal access token')).toBe(true)
    })

    test.each([
      ['personal', 'Personal access token'],
      ['service_account', 'Service account'],
      ['agent', 'Agent'],
    ])('what the CLI asked for: %s', async (requestedType, label) => {
      await mount({ session: pendingSession({ requestedType }) })
      expect(checked(label)).toBe(true)
    })

    test("the CLI's token name, which can be edited and is capped at 64 characters", async () => {
      await mount()
      const name = byId<HTMLInputElement>('webauth-token-name')!
      expect(name.value).toBe('nimish@Nimishs-MacBook-Pro')
      expect(name.maxLength).toBe(64)
      expect(name.disabled).toBe(false)
    })

    test('a long name is cut to 64 characters without splitting an emoji', async () => {
      await mount({ session: pendingSession({ tokenName: 'a' + '\u{1F680}'.repeat(33) }) })
      expect(byId<HTMLInputElement>('webauth-token-name')!.value).toBe('a' + '\u{1F680}'.repeat(31))
    })

    test('a name is needed to approve', async () => {
      await mount({ session: pendingSession({ tokenName: null }) })
      expect(byId<HTMLInputElement>('webauth-token-name')!.value).toBe('')
      expect(button('Approve').disabled).toBe(true)
      await setValue(byId<HTMLInputElement>('webauth-token-name')!, '   ')
      expect(button('Approve').disabled).toBe(true)
      await setValue(byId<HTMLInputElement>('webauth-token-name')!, 'laptop')
      expect(button('Approve').disabled).toBe(false)
    })

    test('24 hours when neither the CLI nor this browser has a say', async () => {
      await mount()
      expect(byId<HTMLSelectElement>('webauth-expiry')!.value).toBe(String(DAY))
      expect(text()).not.toContain('Your saved choice on this browser.')
      expect(text()).toMatch(/Expires [A-Z][a-z]{2} \d{1,2}(st|nd|rd|th), \d{1,2}:\d{2} [AP]M/)
    })

    test('the six choices, in order', async () => {
      await mount()
      const labels = Array.from(byId<HTMLSelectElement>('webauth-expiry')!.options)
        .filter((option) => option.value !== '')
        .map((option) => option.textContent)
      expect(labels).toEqual(['24 hours', '7 days', '30 days', '60 days', '90 days', 'Never'])
    })

    test("the CLI's lifetime, over a saved choice", async () => {
      localStorage.setItem(
        EXPIRY_KEY,
        JSON.stringify([{ memberId: 'member-1', lifetime: 7 * DAY }])
      )
      await mount({ session: pendingSession({ requestedLifetime: 30 * DAY }) })
      expect(byId<HTMLSelectElement>('webauth-expiry')!.value).toBe(String(30 * DAY))
      expect(text()).not.toContain('Your saved choice on this browser.')
    })

    test("the CLI's lifetime as a choice of its own when it is not on the list", async () => {
      await mount({ session: pendingSession({ requestedLifetime: 12 * 3600 }) })
      const expiry = byId<HTMLSelectElement>('webauth-expiry')!
      expect(expiry.value).toBe(String(12 * 3600))
      expect(expiry.selectedOptions[0].textContent).toBe('12 hours')
      expect(expiry.options).toHaveLength(8)
    })

    test('the choice saved in this browser, and says so', async () => {
      localStorage.setItem(EXPIRY_KEY, JSON.stringify([{ memberId: 'member-1', lifetime: 0 }]))
      await mount()
      expect(byId<HTMLSelectElement>('webauth-expiry')!.value).toBe('0')
      expect(text()).toContain('Your saved choice on this browser.')
      expect(text()).toContain('Never expires')
    })

    test("not another member's saved choice", async () => {
      localStorage.setItem(EXPIRY_KEY, JSON.stringify([{ memberId: 'member-2', lifetime: 0 }]))
      await mount()
      expect(byId<HTMLSelectElement>('webauth-expiry')!.value).toBe(String(DAY))
    })

    test('24 hours when what is saved cannot be used', async () => {
      localStorage.setItem(EXPIRY_KEY, JSON.stringify([{ memberId: 'member-1', lifetime: 5 }]))
      await mount()
      expect(byId<HTMLSelectElement>('webauth-expiry')!.value).toBe(String(DAY))
      expect(text()).not.toContain('Your saved choice on this browser.')
    })

    test("another organisation opens on its own member's saved choice", async () => {
      const acme = organisation()
      const globex = organisation({ id: 'org-2', name: 'globex', memberId: 'member-2' })
      localStorage.setItem(
        EXPIRY_KEY,
        JSON.stringify([
          { memberId: 'member-1', lifetime: 7 * DAY },
          { memberId: 'member-2', lifetime: 0 },
        ])
      )
      await mount({ organisations: [acme, globex], active: acme })
      expect(byId<HTMLSelectElement>('webauth-expiry')!.value).toBe(String(7 * DAY))
      await mount({ organisations: [acme, globex], active: globex })
      expect(byId<HTMLSelectElement>('webauth-expiry')!.value).toBe('0')
      expect(text()).toContain('Your saved choice on this browser.')
    })

    test('a choice made on the page survives a change of organisation', async () => {
      const acme = organisation()
      const globex = organisation({ id: 'org-2', name: 'globex', memberId: 'member-2' })
      localStorage.setItem(EXPIRY_KEY, JSON.stringify([{ memberId: 'member-2', lifetime: 0 }]))
      await mount({ organisations: [acme, globex], active: acme })
      await setValue(byId<HTMLSelectElement>('webauth-expiry')!, String(30 * DAY))
      await mount({ organisations: [acme, globex], active: globex })
      expect(byId<HTMLSelectElement>('webauth-expiry')!.value).toBe(String(30 * DAY))
      expect(text()).not.toContain('Your saved choice on this browser.')
    })

    test('the saved line goes once the user picks something else', async () => {
      localStorage.setItem(
        EXPIRY_KEY,
        JSON.stringify([{ memberId: 'member-1', lifetime: 7 * DAY }])
      )
      await mount()
      expect(text()).toContain('Your saved choice on this browser.')
      await setValue(byId<HTMLSelectElement>('webauth-expiry')!, String(30 * DAY))
      expect(text()).not.toContain('Your saved choice on this browser.')
    })
  })

  describe('the pin box', () => {
    test('is shown and ticked when the request carries a device', async () => {
      await mount()
      expect(text()).toContain('Pin this token to this device (DPoP) (Recommended)')
      // It sits with the device it is about
      expect(container.querySelector('section[aria-label="Device"]')!.contains(pinBox())).toBe(true)
      expect(text()).toContain('Prevents token use in the case of exfiltration.')
      expect(pinBox()!.getAttribute('aria-checked')).toBe('true')
    })

    test('is ticked for a software key too', async () => {
      await mount({
        session: pendingSession({
          device: { name: 'ci-runner', keyKind: 'software', fingerprint: 'ffffffffffffffff' },
        }),
      })
      expect(pinBox()!.getAttribute('aria-checked')).toBe('true')
    })

    test('is not shown when the CLI has no device key', async () => {
      await mount({ session: pendingSession({ device: null }) })
      expect(pinBox()).toBeNull()
      expect(text()).not.toContain('DPoP')
    })

    test('is the same box for every way to sign in, Agent included', async () => {
      await mount()
      for (const kind of ['Agent', 'Service account', 'Personal access token']) {
        await click(radio(kind))
        expect(pinBox()!.getAttribute('aria-checked')).toBe('true')
        expect(pinBox()!.disabled).toBe(false)
        expect(text()).toContain('Prevents token use in the case of exfiltration.')
      }
      expect(text()).not.toContain('Not available')
      // A choice made for one carries to the others
      await click(pinBox()!)
      await click(radio('Agent'))
      expect(pinBox()!.getAttribute('aria-checked')).toBe('false')
    })

    test('one row under the choices for each way to sign in, so nothing below it moves', async () => {
      queries.GetWebAuthServiceAccounts = {
        serviceAccounts: [
          { id: 'sa-1', name: 'deploy', serverSideKeyManagementEnabled: true, handlers: [] },
        ],
      }
      await mount()
      const row = () => container.querySelector('[data-testid="webauth-kind-row"]')!
      expect(row().getAttribute('class')).toContain('min-h-')
      expect(row().querySelector('[data-testid="webauth-account"]')!.textContent).toBe(
        'nimish@example.com'
      )
      await click(radio('Service account'))
      expect(row().contains(byId('webauth-service-account'))).toBe(true)
      expect(row().querySelector('[data-testid="webauth-account"]')).toBeNull()
      // The name and the expiry share one line, after that row
      const line = byId('webauth-token-name')!.closest('.grid')!
      expect(line.contains(byId('webauth-expiry'))).toBe(true)
      expect(row().compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })
  })

  describe('the keyring', () => {
    const unlockDialog = () => container.querySelector('[data-testid="unlock-keyring"]')

    test('a locked keyring is not asked for until Approve', async () => {
      await mount({ keyring: null })
      expect(unlockDialog()).toBeNull()
      expect(button('Approve').disabled).toBe(false)
    })

    test('Approve asks for it, for the chosen organisation, and makes nothing yet', async () => {
      await mount({ keyring: null })
      await approve()
      expect(unlockDialog()!.getAttribute('data-organisation')).toBe('org-1')
      expect(mutations.CreateNewUserToken).not.toHaveBeenCalled()
      expect(onDone).not.toHaveBeenCalled()
    })

    test('once it is open the approval carries on by itself, once', async () => {
      await mount({ keyring: null })
      await approve()
      await mount({ keyring: userKeyring })
      await act(async () => settle())
      expect(mutations.CreateNewUserToken).toHaveBeenCalledTimes(1)
      expect(mutations.SubmitWebAuthTokenOp).toHaveBeenCalledTimes(1)
      expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ result: 'approved' }))
    })

    test('a keyring opened without Approve approves nothing', async () => {
      await mount({ keyring: null })
      await mount({ keyring: userKeyring })
      await act(async () => settle())
      expect(mutations.CreateNewUserToken).not.toHaveBeenCalled()
    })

    test('a key this browser kept unlocks it without asking, so the dialog is mounted', async () => {
      setMemberDeviceKey('member-1', 'aa'.repeat(32))
      await mount({ keyring: null })
      expect(unlockDialog()!.getAttribute('data-organisation')).toBe('org-1')
    })

    test('choosing another organisation drops a pending Approve', async () => {
      const globex = organisation({ id: 'org-2', name: 'globex', memberId: 'member-2' })
      await mount({
        keyring: null,
        organisations: [organisation(), globex],
        active: organisation(),
      })
      await approve()
      expect(unlockDialog()).toBeTruthy()
      await mount({ keyring: null, organisations: [organisation(), globex], active: globex })
      expect(unlockDialog()).toBeNull()
      await mount({ keyring: userKeyring, organisations: [organisation(), globex], active: globex })
      await act(async () => settle())
      expect(mutations.CreateNewUserToken).not.toHaveBeenCalled()
    })

    describe('for an Agent', () => {
      let held: Record<string, unknown>
      const base = {
        id: 'agent-1',
        name: 'Deploy Agent',
        harnessType: 'CLAUDE_CODE',
        status: 'ACTIVE',
        workflows: [{ id: 'wf-1', name: 'Default' }],
      }

      beforeAll(async () => {
        held = {
          ...base,
          serverSideKeyManagementEnabled: false,
          wrappedKeyring: await wrapAgentKeyring(await newAgentKeyring(), userKeyring.publicKey),
        }
      })

      const mountLocked = async (agent: Record<string, unknown>) => {
        queries.GetAgents = { agents: [agent] }
        await mount({ keyring: null, session: pendingSession({ requestedType: 'agent' }) })
        await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      }

      test('one whose key the member holds is not asked for until Approve, which makes nothing yet', async () => {
        await mountLocked(held)
        expect(unlockDialog()).toBeNull()
        expect(button('Approve').disabled).toBe(false)

        await approve()
        expect(unlockDialog()!.getAttribute('data-organisation')).toBe('org-1')
        expect(mutations.CreateAgentTokenOp).not.toHaveBeenCalled()
        expect(mutations.MintAgentTokenOp).not.toHaveBeenCalled()
        expect(onDone).not.toHaveBeenCalled()
      })

      test('once it is open the approval carries on by itself, in the browser, once', async () => {
        await mountLocked(held)
        await approve()
        await mount({ keyring: userKeyring, session: pendingSession({ requestedType: 'agent' }) })
        await act(async () => settle())

        expect(mutations.CreateAgentTokenOp).toHaveBeenCalledTimes(1)
        expect(mutations.MintAgentTokenOp).not.toHaveBeenCalled()
        expect(mutations.SubmitWebAuthTokenOp).toHaveBeenCalledTimes(1)
        expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ result: 'approved' }))
      })

      test('one whose key the server holds needs no keyring', async () => {
        await mountLocked({ ...base, serverSideKeyManagementEnabled: true, wrappedKeyring: null })
        await approve()

        expect(unlockDialog()).toBeNull()
        expect(mutations.MintAgentTokenOp).toHaveBeenCalledTimes(1)
        expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ result: 'approved' }))
      })

      test('with the keyring locked, the server makes it when both hold the key', async () => {
        await mountLocked({ ...held, serverSideKeyManagementEnabled: true })
        await approve()

        expect(unlockDialog()).toBeNull()
        expect(mutations.MintAgentTokenOp).toHaveBeenCalledTimes(1)
        expect(mutations.CreateAgentTokenOp).not.toHaveBeenCalled()
      })

      test('a key this browser kept unlocks it without asking, so the dialog is mounted', async () => {
        setMemberDeviceKey('member-1', 'aa'.repeat(32))
        await mountLocked(held)
        expect(unlockDialog()!.getAttribute('data-organisation')).toBe('org-1')
      })
    })
  })

  describe('organisations', () => {
    const acme = organisation()
    const globex = organisation({ id: 'org-2', name: 'globex', memberId: 'member-2' })

    // One organisation is named in the title bar. Several are a list there.
    const named = () =>
      container.querySelector('[data-testid="webauth-organisation"]')?.textContent ?? null
    const picker = () => byId<HTMLSelectElement>('webauth-organisation')
    const offered = () =>
      Array.from(picker()!.options)
        .filter((option) => option.value !== '')
        .map((option) => ({ text: option.textContent, disabled: option.disabled }))

    test('one organisation is used without asking', async () => {
      await mount()
      expect(named()).toBe('acme')
      expect(picker()).toBeNull()
      // Said to be the organisation, with the member's role in it
      const header = container.querySelector('form > header')!
      expect(header.textContent).toContain('Organisation')
      expect(header.textContent).toContain('Developer')
      expect(radio('Personal access token')).toBeTruthy()
    })

    test('several are a list in the title bar, and nothing else is asked until one is chosen', async () => {
      await mount({ organisations: [acme, globex] })
      expect(named()).toBeNull()
      expect(container.querySelector('form > header')!.contains(picker())).toBe(true)
      expect(container.querySelector('label[for="webauth-organisation"]')!.textContent).toBe(
        'Organisation'
      )
      expect(picker()!.value).toBe('')
      expect(picker()!.options[0].textContent).toBe('Choose an organisation')
      expect(offered()).toEqual([
        { text: 'acme', disabled: false },
        { text: 'globex', disabled: false },
      ])
      expect(text()).toContain('Choose an organisation to continue.')
      expect(radio('Personal access token')).toBeUndefined()
      expect(container.querySelector('[data-testid="unlock-keyring"]')).toBeNull()
      expect(button('Approve').disabled).toBe(true)
      // A request can be denied without choosing
      expect(button('Deny').disabled).toBe(false)
    })

    describe('the one it opens on', () => {
      const owned = organisation({
        id: 'org-2',
        name: 'globex',
        memberId: 'member-2',
        role: { name: 'Owner', description: '', color: '', permissions: permissions() },
      })

      test('one the user owns, when nothing was chosen before', async () => {
        await mount({ organisations: [acme, owned] })
        expect(setActiveOrganisation).toHaveBeenCalledTimes(1)
        expect(setActiveOrganisation).toHaveBeenCalledWith(owned)
      })

      test('the one the user last made a token in, over one they own', async () => {
        await mount({ organisations: [acme, owned], lastOrganisationId: 'org-1' })
        expect(setActiveOrganisation).toHaveBeenCalledTimes(1)
        expect(setActiveOrganisation).toHaveBeenCalledWith(acme)
      })

      test('one they own, when the last one is no longer theirs', async () => {
        await mount({ organisations: [acme, owned], lastOrganisationId: 'org-gone' })
        expect(setActiveOrganisation).toHaveBeenCalledWith(owned)
      })

      test('one where the account keys are set up, over one they own without them', async () => {
        await mount({ organisations: [acme, { ...owned, keyring: '' }] })
        expect(setActiveOrganisation).toHaveBeenCalledTimes(1)
        expect(setActiveOrganisation).toHaveBeenCalledWith(acme)
      })

      test('an organisation that is already active is left alone', async () => {
        await mount({ organisations: [acme, owned], active: acme, lastOrganisationId: 'org-2' })
        expect(setActiveOrganisation).not.toHaveBeenCalled()
      })

      test('nothing about the organisation is kept in the browser', async () => {
        await mount({ organisations: [acme, owned], active: acme })
        await setValue(picker()!, 'org-2')
        expect(setActiveOrganisation).toHaveBeenCalledWith(owned)
        await approve()
        expect(Object.keys(localStorage).filter((key) => /organisation/i.test(key))).toEqual([])
      })
    })

    test('the order: organisation, device with its code, how to sign in, the token name', async () => {
      await mount({ organisations: [acme, globex], active: acme })
      const before = (first: Element, second: Element) =>
        !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING)
      const device = container.querySelector('section[aria-label="Device"]')!
      expect(before(picker()!, device)).toBe(true)
      expect(
        device.contains(container.querySelector('[data-testid="webauth-verification-code"]'))
      ).toBe(true)
      expect(device.textContent).toContain('203.0.113.7')
      expect(before(device, radio('Personal access token'))).toBe(true)
      expect(before(radio('Personal access token'), byId('webauth-token-name')!)).toBe(true)
    })

    test('choosing one makes it the active organisation', async () => {
      await mount({ organisations: [acme, globex] })
      await setValue(picker()!, 'org-2')
      expect(setActiveOrganisation).toHaveBeenCalledWith(globex)
    })

    test('the chosen one unlocks its own keyring and makes its own tokens', async () => {
      await mount({ organisations: [acme, globex], active: globex, keyring: null })
      expect(picker()!.value).toBe('org-2')
      // Choosing it asked for nothing
      expect(container.querySelector('[data-testid="unlock-keyring"]')).toBeNull()
      await approve()
      expect(
        container.querySelector('[data-testid="unlock-keyring"]')!.getAttribute('data-organisation')
      ).toBe('org-2')
      await mount({ organisations: [acme, globex], active: globex })
      await act(async () => settle())
      expect(mutations.CreateNewUserToken.mock.calls[0][0].variables.orgId).toBe('org-2')
    })

    test('the fresh copy from the list is used, not the one that was made active', async () => {
      const stale = organisation({ keyring: '' })
      await mount({ organisations: [acme], active: stale })
      expect(mockPush).not.toHaveBeenCalled()
      expect(radio('Personal access token')).toBeTruthy()
    })

    test('one that requires SSO cannot be chosen from another session', async () => {
      const locked = organisation({
        id: 'org-3',
        name: 'initech',
        requireSso: true,
        ssoProviders: [{ name: 'Okta', enabled: true }],
      })
      await mount({ organisations: [acme, locked] })
      expect(offered()).toEqual([
        { text: 'acme', disabled: false },
        { text: 'initech · SSO required', disabled: true },
      ])
    })

    test('a single organisation that requires SSO shows why there is no form', async () => {
      const locked = organisation({ memberScimManaged: true })
      await mount({ organisations: [locked], active: locked })
      expect(offered()).toEqual([{ text: 'acme · SSO required', disabled: true }])
      expect(container.querySelector('[data-testid="webauth-no-organisation"]')!.textContent).toBe(
        'Sign in with SSO to use acme.'
      )
      expect(radio('Personal access token')).toBeUndefined()
      expect(mockPush).not.toHaveBeenCalled()
      expect(button('Approve').disabled).toBe(true)
    })

    test('it can be chosen from a session signed in through its SSO', async () => {
      mockUser.current = { authMethod: 'sso', authSsoOrgId: 'org-1', userId: undefined }
      const sso = organisation({ requireSso: true })
      await mount({ organisations: [sso], active: sso })
      expect(radio('Personal access token')).toBeTruthy()
    })

    test('one pending deletion cannot be chosen', async () => {
      const going = organisation({ id: 'org-4', name: 'hooli', deletedAt: '2026-12-01T00:00:00Z' })
      await mount({ organisations: [acme, going] })
      expect(offered()).toEqual([
        { text: 'acme', disabled: false },
        { text: 'hooli · pending deletion', disabled: true },
      ])
    })

    test('a member with no account keys there sets them up, and comes back to the link', async () => {
      const bare = organisation({ keyring: '' })
      await mount({ organisations: [bare], active: bare })
      expect(mockPush).toHaveBeenCalledTimes(1)
      const path = mockPush.mock.calls[0][0] as string
      expect(path.startsWith('/acme/account-init?callbackUrl=')).toBe(true)
      expect(new URL(path, 'http://localhost').searchParams.get('callbackUrl')).toBe(
        `/webauth/v2/${SESSION_ID}/${cli.linkKey}`
      )
      // Nothing of the form is offered meanwhile
      expect(button('Approve')).toBeUndefined()
      expect(container.querySelector('[data-testid="unlock-keyring"]')).toBeNull()
    })

    describe('with another to choose, one where the account keys are not set up', () => {
      const bare = organisation({ id: 'org-2', name: 'globex', memberId: 'member-2', keyring: '' })
      const notice = () => container.querySelector('[data-testid="webauth-no-account-keys"]')

      test('says so on the page, and does not leave it', async () => {
        await mount({ organisations: [acme, bare], active: bare, keyring: null })
        expect(mockPush).not.toHaveBeenCalled()
        expect(picker()!.value).toBe('org-2')
        expect(offered()).toEqual([
          { text: 'acme', disabled: false },
          { text: 'globex', disabled: false },
        ])
        expect(notice()!.textContent).toContain('Your account keys in globex are not set up yet.')
        expect(notice()!.textContent).toContain('Or choose another organisation.')
        await setValue(picker()!, 'org-1')
        expect(setActiveOrganisation).toHaveBeenCalledWith(acme)
      })

      test('cannot be approved with, and asks for no password', async () => {
        await mount({ organisations: [acme, bare], active: bare, keyring: null })
        expect(radio('Personal access token')).toBeUndefined()
        expect(byId('webauth-token-name')).toBeNull()
        expect(pinBox()).toBeNull()
        expect(button('Approve').disabled).toBe(true)
        // Enter in the form does not get round the button
        await act(async () => {
          container
            .querySelector('form')!
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
          await settle()
        })
        expect(container.querySelector('[data-testid="unlock-keyring"]')).toBeNull()
        for (const mutation of Object.values(mutations)) expect(mutation).not.toHaveBeenCalled()
        // The request can still be denied
        expect(button('Deny').disabled).toBe(false)
      })

      test.each([
        ['for its member', () => setMemberDeviceKey('member-2', 'aa'.repeat(32))],
        [
          'for a password user',
          () => {
            mockUser.current.userId = 'user-1'
            setDeviceKey('user-1', 'aa'.repeat(32))
          },
        ],
      ])('mounts no unlock dialog, even with a key this browser kept %s', async (_, keep) => {
        keep()
        await mount({ organisations: [acme, bare], active: bare, keyring: null })
        const unlock = () => container.querySelector('[data-testid="unlock-keyring"]')
        expect(unlock()).toBeNull()
        await act(async () => {
          container
            .querySelector('form')!
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
          await settle()
        })
        expect(unlock()).toBeNull()
      })

      test('has its keys set up from a button, then comes back to the link', async () => {
        await mount({ organisations: [acme, bare], active: bare, keyring: null })
        await click(button('Set up account keys'))
        expect(mockPush).toHaveBeenCalledTimes(1)
        const path = mockPush.mock.calls[0][0] as string
        expect(path.startsWith('/globex/account-init?callbackUrl=')).toBe(true)
        expect(new URL(path, 'http://localhost').searchParams.get('callbackUrl')).toBe(
          `/webauth/v2/${SESSION_ID}/${cli.linkKey}`
        )
      })

      test('is left at once when the other cannot be signed in to', async () => {
        const locked = organisation({ requireSso: true })
        await mount({ organisations: [locked, bare], active: bare, keyring: null })
        expect(mockPush).toHaveBeenCalledTimes(1)
        expect((mockPush.mock.calls[0][0] as string).startsWith('/globex/account-init?')).toBe(true)
        expect(button('Approve')).toBeUndefined()
      })
    })
  })

  describe('approving as yourself', () => {
    test('makes a personal access token here and pins it to the request', async () => {
      await mount()
      await approve()

      expect(mutations.CreateNewUserToken).toHaveBeenCalledTimes(1)
      const { variables } = mutations.CreateNewUserToken.mock.calls[0][0]
      expect(variables).toMatchObject({
        orgId: 'org-1',
        name: 'nimish@Nimishs-MacBook-Pro',
        pinSessionId: SESSION_ID,
        pinSessionKey: cli.linkKey,
      })
      expect(variables.identityKey).toBe(await getUserKxPublicKey(userKeyring.publicKey))
      expect(variables.token).toMatch(/^[0-9a-f]{64}$/)
      expect(variables.wrappedKeyShare).toMatch(/^[0-9a-f]+$/)
    })

    test('the token expires when the page said it would', async () => {
      await mount()
      const before = Date.now()
      await approve()
      const { expiry } = mutations.CreateNewUserToken.mock.calls[0][0].variables
      expect(expiry).toBeGreaterThanOrEqual(before + DAY * 1000)
      expect(expiry).toBeLessThanOrEqual(Date.now() + DAY * 1000)
    })

    test('Never sends no expiry', async () => {
      await mount()
      await setValue(byId<HTMLSelectElement>('webauth-expiry')!, '0')
      await approve()
      expect(mutations.CreateNewUserToken.mock.calls[0][0].variables.expiry).toBeNull()
      expect(submitted().payload.lifetime).toBe(0)
    })

    test('the edited name and the chosen expiry are what the token gets', async () => {
      await mount({ session: pendingSession({ requestedLifetime: 30 * DAY }) })
      await setValue(byId<HTMLInputElement>('webauth-token-name')!, '  work-laptop  ')
      await setValue(byId<HTMLSelectElement>('webauth-expiry')!, String(7 * DAY))
      await approve()
      expect(mutations.CreateNewUserToken.mock.calls[0][0].variables.name).toBe('work-laptop')
      expect(submitted().payload.lifetime).toBe(7 * DAY)
    })

    test('sends no pin arguments when the box is unticked', async () => {
      await mount()
      await click(pinBox()!)
      expect(pinBox()!.getAttribute('aria-checked')).toBe('false')
      // Anywhere on its box does the same, once per click
      const box = container.querySelector<HTMLElement>('[data-testid="webauth-pin"]')!
      await click(box)
      expect(pinBox()!.getAttribute('aria-checked')).toBe('true')
      await click(box.querySelector('p')!)
      expect(pinBox()!.getAttribute('aria-checked')).toBe('false')
      await click(pinBox()!)
      expect(pinBox()!.getAttribute('aria-checked')).toBe('true')
      await click(box)
      expect(pinBox()!.getAttribute('aria-checked')).toBe('false')
      await approve()
      const { variables } = mutations.CreateNewUserToken.mock.calls[0][0]
      expect(variables).not.toHaveProperty('pinSessionId')
      expect(variables).not.toHaveProperty('pinSessionKey')
      expect(submitted().payload.pinned).toBe(false)
    })

    test('offline access is on unless unticked', async () => {
      await mount()
      expect(offlineBox()!.getAttribute('aria-checked')).toBe('true')
      await approve()
      expect(mutations.CreateNewUserToken.mock.calls[0][0].variables.offlineAccess).toBe(true)
    })

    test('unticking offline access turns it off on the token', async () => {
      await mount()
      await click(container.querySelector<HTMLElement>('[data-testid="webauth-offline"]')!)
      expect(offlineBox()!.getAttribute('aria-checked')).toBe('false')
      // The DPoP box is a separate choice
      expect(pinBox()!.getAttribute('aria-checked')).toBe('true')
      await approve()
      expect(mutations.CreateNewUserToken.mock.calls[0][0].variables.offlineAccess).toBe(false)
    })

    test('sends no pin arguments when the CLI has no device key', async () => {
      await mount({ session: pendingSession({ device: null }) })
      await approve()
      expect(mutations.CreateNewUserToken.mock.calls[0][0].variables).not.toHaveProperty(
        'pinSessionId'
      )
      expect(submitted().payload.pinned).toBe(false)
    })

    test("seals the token and the email to the request's key", async () => {
      await mount()
      await approve()

      const { variables, payload } = submitted()
      expect(variables.sessionId).toBe(SESSION_ID)
      // The backend is sent the link key, never the 1216-byte key
      expect(variables.linkKey).toBe(cli.linkKey)
      expect(variables).not.toHaveProperty('cliPublicKey')
      expect(payload.pss.startsWith('ph:xw1:')).toBe(true)
      expect(payload.email.startsWith('ph:xw1:')).toBe(true)
      expect(Object.keys(payload).sort()).toEqual(['email', 'lifetime', 'pinned', 'pss'])
      expect(payload.pinned).toBe(true)
      expect(payload.lifetime).toBe(DAY)

      const made = mutations.CreateNewUserToken.mock.calls[0][0].variables
      const token = await open(payload.pss)
      expect(token.startsWith(`pss_user:v1:${made.token}:${made.identityKey}:`)).toBe(true)
      expect(await open(payload.email, 'email')).toBe('nimish@example.com')
      // Each is sealed for its own field: the email does not open as the token
      await expect(open(payload.email, 'pss')).rejects.toThrow()
      // Only the sealed copy leaves the browser
      expect(variables.wrappedPayload).not.toContain(made.token)
    })

    test('then says it is done, with what was made', async () => {
      await mount()
      await approve()
      expect(onDone).toHaveBeenCalledTimes(1)
      expect(onDone.mock.calls[0][0]).toMatchObject({
        result: 'approved',
        kind: 'personal',
        signedInAs: 'nimish@example.com',
        workflow: null,
        tokenName: 'nimish@Nimishs-MacBook-Pro',
        pinnedTo: "Pinned to Nimish's MacBook Pro",
      })
      expect(onDone.mock.calls[0][0].expiry).toMatch(/^Expires [A-Z]/)
      expect(mutations.RevokeUserToken).not.toHaveBeenCalled()
      expect(onEnded).not.toHaveBeenCalled()
    })
  })

  describe('the saved expiry', () => {
    test('is written when the user changed it and the approval went through', async () => {
      await mount()
      await setValue(byId<HTMLSelectElement>('webauth-expiry')!, String(30 * DAY))
      await approve()
      expect(JSON.parse(localStorage.getItem(EXPIRY_KEY)!)).toEqual([
        { memberId: 'member-1', lifetime: 30 * DAY },
      ])
    })

    test('is not written when the expiry was left at the default', async () => {
      await mount()
      await approve()
      expect(onDone).toHaveBeenCalled()
      expect(localStorage.getItem(EXPIRY_KEY)).toBeNull()
    })

    test('is not written when the value came from the CLI', async () => {
      await mount({ session: pendingSession({ requestedLifetime: 30 * DAY }) })
      await approve()
      expect(onDone).toHaveBeenCalled()
      expect(localStorage.getItem(EXPIRY_KEY)).toBeNull()
    })

    test('is not written when the approval failed', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue(refusal('No'))
      await mount()
      await setValue(byId<HTMLSelectElement>('webauth-expiry')!, String(30 * DAY))
      await approve()
      expect(onDone).not.toHaveBeenCalled()
      expect(localStorage.getItem(EXPIRY_KEY)).toBeNull()
    })

    test('is not written when the request is denied', async () => {
      await mount()
      await setValue(byId<HTMLSelectElement>('webauth-expiry')!, String(30 * DAY))
      await click(button('Deny'))
      expect(localStorage.getItem(EXPIRY_KEY)).toBeNull()
    })
  })

  describe('approving as a service account', () => {
    const handled = async () => ({
      id: 'sa-1',
      name: 'deploy-bot',
      serverSideKeyManagementEnabled: false,
      accessBeyondCaller: [],
      handlers: [
        {
          id: 'handler-1',
          // The account's own signing keys, wrapped for the user
          wrappedKeyring: await encryptAsymmetric(
            JSON.stringify(accountKeyring),
            await getUserKxPublicKey(userKeyring.publicKey)
          ),
          user: { self: true },
        },
      ],
    })
    const serverSide = {
      id: 'sa-2',
      name: 'team-bot',
      serverSideKeyManagementEnabled: true,
      accessBeyondCaller: [],
      handlers: [],
    }
    const unreachable = {
      id: 'sa-3',
      name: 'other-bot',
      serverSideKeyManagementEnabled: false,
      accessBeyondCaller: [],
      handlers: [{ id: 'handler-2', wrappedKeyring: 'ph:v1:x:y', user: { self: false } }],
    }
    const beyond = {
      id: 'sa-4',
      name: 'admin-bot',
      serverSideKeyManagementEnabled: true,
      accessBeyondCaller: ['permissions'],
      handlers: [],
    }
    let accountKeyring: { publicKey: string; privateKey: string }

    beforeAll(async () => {
      await _sodium.ready
      const signing = _sodium.crypto_sign_keypair()
      accountKeyring = {
        publicKey: _sodium.to_hex(signing.publicKey),
        privateKey: _sodium.to_hex(signing.privateKey),
      }
    })

    const mountAs = async (accounts: any[], extra: Mounted = {}) => {
      queries.GetWebAuthServiceAccounts = { serviceAccounts: accounts }
      await mount({ session: pendingSession({ requestedType: 'service_account' }), ...extra })
    }

    test('asks which one', async () => {
      await mountAs([await handled(), serverSide])
      expect(byId<HTMLSelectElement>('webauth-service-account')!.value).toBe('')
      expect(button('Approve').disabled).toBe(true)
      expect(useQuery).toHaveBeenCalledWith(
        'GetWebAuthServiceAccounts',
        expect.objectContaining({ variables: { orgId: 'org-1' }, skip: false })
      )
    })

    test('does not load service accounts until that is the choice', async () => {
      await mount()
      expect(useQuery).toHaveBeenCalledWith(
        'GetWebAuthServiceAccounts',
        expect.objectContaining({ skip: true })
      )
    })

    const createLink = () =>
      Array.from(container.querySelectorAll('a')).find((link) =>
        link.textContent?.startsWith('Create a service account')
      )

    test('says so when there are none', async () => {
      await mountAs([])
      expect(text()).toContain('There are no service accounts you can sign in as')
      expect(button('Approve').disabled).toBe(true)
      // This member may not make one, so nothing is offered
      expect(createLink()).toBeUndefined()
    })

    test('links to the service accounts page for a member who may make one', async () => {
      const canCreate = JSON.stringify({
        ...JSON.parse(permissions()),
        permissions: { Agents: ['read'], ServiceAccounts: ['create', 'read'] },
      })
      const role = { ...organisation().role, permissions: canCreate }
      await mountAs([], { organisations: [organisation({ role })] })
      expect(createLink()?.getAttribute('href')).toBe('/acme/access/service-accounts')
      expect(createLink()?.getAttribute('target')).toBe('_blank')
    })

    test('greys out one the user cannot make a token for', async () => {
      await mountAs([unreachable, beyond, serverSide])
      const options = Array.from(byId<HTMLSelectElement>('webauth-service-account')!.options)
      expect(options.find((option) => option.value === 'sa-3')!.disabled).toBe(true)
      expect(options.find((option) => option.value === 'sa-4')!.disabled).toBe(true)
      expect(options.find((option) => option.value === 'sa-2')!.disabled).toBe(false)
      const note = (id: string) =>
        container
          .querySelector(`[data-option-mark="webauth-service-account:${id}"]`)!
          .getAttribute('data-note')
      expect(note('sa-3')).toBe('You cannot make a token for it')
      expect(note('sa-2')).toBeNull()
    })

    test('each is listed with its mark and role, and a page to open', async () => {
      await mountAs([{ ...serverSide, role: { id: 'r1', name: 'Service' } }])
      const picker = byId<HTMLSelectElement>('webauth-service-account')!
      expect(picker.getAttribute('data-heading')).toBe('Service accounts in acme')
      const row = container.querySelector(
        `[data-option-mark="webauth-service-account:${serverSide.id}"]`
      )!
      expect(row.getAttribute('data-href')).toBe(`/acme/access/service-accounts/${serverSide.id}`)
      expect(row.querySelector('[data-testid="avatar"]')).toBeTruthy()
      expect(row.querySelector('[data-option-detail]')!.textContent).toBe('Service')
      // The chosen one can be opened from the label too
      expect(link('View service account')).toBeUndefined()
      await setValue(picker, serverSide.id)
      const view = link('View service account')!
      expect(view.getAttribute('href')).toBe(`/acme/access/service-accounts/${serverSide.id}`)
      expect(view.getAttribute('target')).toBe('_blank')
    })

    test('a handler makes the token in the browser, signed with the account keys', async () => {
      await mountAs([await handled()])
      await setValue(byId<HTMLSelectElement>('webauth-service-account')!, 'sa-1')
      await approve()

      expect(mutations.CreateSAToken).toHaveBeenCalledTimes(1)
      expect(mutations.CreateServerSideSAToken).not.toHaveBeenCalled()
      const { variables } = mutations.CreateSAToken.mock.calls[0][0]
      expect(variables).toMatchObject({
        serviceAccountId: 'sa-1',
        name: 'nimish@Nimishs-MacBook-Pro',
        identityKey: await getUserKxPublicKey(accountKeyring.publicKey),
        pinSessionId: SESSION_ID,
        pinSessionKey: cli.linkKey,
      })
      expect(variables.signature).toMatch(/^[0-9a-f]{128}$/)

      const { payload } = submitted()
      expect(Object.keys(payload).sort()).toEqual(['lifetime', 'pinned', 'pss'])
      expect(payload.pinned).toBe(true)
      expect((await open(payload.pss)).startsWith(`pss_service:v2:${variables.token}:`)).toBe(true)
      expect(onDone.mock.calls[0][0]).toMatchObject({
        kind: 'service_account',
        signedInAs: 'deploy-bot',
      })
    })

    test('the server makes it when it manages the account keys', async () => {
      await mountAs([serverSide])
      await setValue(byId<HTMLSelectElement>('webauth-service-account')!, 'sa-2')
      await approve()

      expect(mutations.CreateSAToken).not.toHaveBeenCalled()
      const { variables } = mutations.CreateServerSideSAToken.mock.calls[0][0]
      expect(variables).toMatchObject({
        serviceAccountId: 'sa-2',
        name: 'nimish@Nimishs-MacBook-Pro',
        pinSessionId: SESSION_ID,
        pinSessionKey: cli.linkKey,
      })
      expect(typeof variables.expiry).toBe('number')
      expect(await open(submitted().payload.pss)).toBe('pss_service:v2:server-made')
    })

    test('a service account token is made without offline access when unticked', async () => {
      await mountAs([serverSide])
      await setValue(byId<HTMLSelectElement>('webauth-service-account')!, 'sa-2')
      await click(offlineBox()!)
      await approve()
      expect(mutations.CreateServerSideSAToken.mock.calls[0][0].variables.offlineAccess).toBe(false)
    })

    test('unticking the pin box leaves the pin arguments out', async () => {
      await mountAs([serverSide])
      await setValue(byId<HTMLSelectElement>('webauth-service-account')!, 'sa-2')
      await click(pinBox()!)
      await approve()
      expect(mutations.CreateServerSideSAToken.mock.calls[0][0].variables).not.toHaveProperty(
        'pinSessionId'
      )
    })

    test('a token the CLI never got is deleted', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue(refusal('No'))
      await mountAs([serverSide])
      await setValue(byId<HTMLSelectElement>('webauth-service-account')!, 'sa-2')
      await approve()
      expect(mutations.DeleteServiceAccountTokenOp).toHaveBeenCalledWith({
        variables: { id: 'sat-2' },
      })
      expect(onDone).not.toHaveBeenCalled()
    })

    test('choosing another organisation forgets the account', async () => {
      const acme = organisation()
      const globex = organisation({ id: 'org-2', name: 'globex', memberId: 'member-2' })
      queries.GetWebAuthServiceAccounts = { serviceAccounts: [serverSide] }
      await mount({
        organisations: [acme, globex],
        active: acme,
        session: pendingSession({ requestedType: 'service_account' }),
      })
      await setValue(byId<HTMLSelectElement>('webauth-service-account')!, 'sa-2')
      expect(button('Approve').disabled).toBe(false)
      await mount({
        organisations: [acme, globex],
        active: globex,
        session: pendingSession({ requestedType: 'service_account' }),
      })
      expect(byId<HTMLSelectElement>('webauth-service-account')!.value).toBe('')
      expect(button('Approve').disabled).toBe(true)
    })
  })

  describe('approving as an Agent', () => {
    let agentKeyring: AgentKeyring
    // The member holds the key of the first: its tokens are made in the browser
    let agents: Record<string, any>[]
    // Its key is held by the server only
    let serverKept: Record<string, any>
    // Neither the member nor the server holds its key
    const outOfReach = {
      id: 'agent-5',
      name: 'Other Agent',
      harnessType: 'CODEX',
      status: 'ACTIVE',
      serverSideKeyManagementEnabled: false,
      wrappedKeyring: null,
      workflows: [{ id: 'wf-5', name: 'Default' }],
    }

    beforeAll(async () => {
      agentKeyring = await newAgentKeyring()
      agents = [
        {
          id: 'agent-1',
          name: 'Deploy Agent',
          harnessType: 'CLAUDE_CODE',
          status: 'ACTIVE',
          serverSideKeyManagementEnabled: false,
          wrappedKeyring: await wrapAgentKeyring(agentKeyring, userKeyring.publicKey),
          workflows: [
            { id: 'wf-1', name: 'Default' },
            { id: 'wf-2', name: 'Releases' },
          ],
        },
        {
          id: 'agent-2',
          name: 'Paused Agent',
          harnessType: 'CODEX',
          status: 'DISABLED',
          serverSideKeyManagementEnabled: true,
          wrappedKeyring: null,
          workflows: [{ id: 'wf-3', name: 'Default' }],
        },
        {
          id: 'agent-3',
          name: 'Empty Agent',
          harnessType: 'OPENCODE',
          status: 'ACTIVE',
          serverSideKeyManagementEnabled: true,
          wrappedKeyring: null,
          workflows: [],
        },
      ]
      serverKept = {
        id: 'agent-4',
        name: 'Server Agent',
        harnessType: 'CODEX',
        status: 'ACTIVE',
        serverSideKeyManagementEnabled: true,
        wrappedKeyring: null,
        workflows: [{ id: 'wf-4', name: 'Default' }],
      }
    })

    const mountAsAgent = async (extra: Mounted = {}, listed = agents) => {
      queries.GetAgents = { agents: listed }
      await mount({ session: pendingSession({ requestedType: 'agent' }), ...extra })
    }
    const created = () => mutations.CreateAgentTokenOp.mock.calls[0][0].variables

    test('asks which Agent and which Workflow', async () => {
      await mountAsAgent()
      expect(byId<HTMLSelectElement>('webauth-agent')!.value).toBe('')
      expect(byId<HTMLSelectElement>('webauth-workflow')!.disabled).toBe(true)
      expect(button('Approve').disabled).toBe(true)
    })

    test('offers only Agents that can be given a token', async () => {
      await mountAsAgent()
      const offered = Array.from(byId<HTMLSelectElement>('webauth-agent')!.options)
        .filter((option) => option.value !== '')
        .map((option) => option.textContent)
      expect(offered).toEqual(['Deploy Agent'])
    })

    test('greys out one whose key neither the member nor the server holds, and says why', async () => {
      await mountAsAgent({}, [agents[0], serverKept, outOfReach])
      const options = Array.from(byId<HTMLSelectElement>('webauth-agent')!.options)
      expect(options.find((option) => option.value === 'agent-5')!.disabled).toBe(true)
      expect(options.find((option) => option.value === 'agent-1')!.disabled).toBe(false)
      expect(options.find((option) => option.value === 'agent-4')!.disabled).toBe(false)
      const note = (id: string) =>
        container
          .querySelector(`[data-option-mark="webauth-agent:${id}"]`)!
          .getAttribute('data-note')
      expect(note('agent-5')).toBe("You do not hold this Agent's key")
      expect(note('agent-1')).toBeNull()
      expect(note('agent-4')).toBeNull()
    })

    test('one that cannot be given a token is never approved, even if it gets chosen', async () => {
      await mountAsAgent({}, [outOfReach])
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-5')
      expect(button('Approve').disabled).toBe(true)
      await act(async () => {
        container
          .querySelector('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        await settle()
      })
      expect(mutations.CreateAgentTokenOp).not.toHaveBeenCalled()
      expect(mutations.MintAgentTokenOp).not.toHaveBeenCalled()
      expect(container.querySelector('[data-testid="unlock-keyring"]')).toBeNull()
    })

    test.each([
      ['CLAUDE_CODE', 'claude_code'],
      ['CODEX', 'codex'],
      ['OPENCODE', 'opencode'],
      ['CURSOR', 'cursor'],
      ['SOMETHING_NEW', 'other'],
    ])("each Agent carries its own AI tool's mark: %s", async (harnessType, expected) => {
      queries.GetAgents = { agents: [{ ...agents[0], harnessType }] }
      await mount({ session: pendingSession({ requestedType: 'agent' }) })
      const mark = container.querySelector('[data-option-mark="webauth-agent:agent-1"] svg')!
      expect(firstPath(mark.outerHTML)).toBe(await markPath(expected))
      expect(mark.getAttribute('aria-hidden')).toBe('true')
    })

    describe('making a new Agent from here', () => {
      const createPermissions = JSON.stringify({
        permissions: { Agents: ['read', 'create'] },
        app_permissions: {},
        agent_permissions: { AgentTokens: ['create'] },
        global_access: false,
      })
      const creator = organisation({
        role: { name: 'Developer', description: '', color: '', permissions: createPermissions },
      })
      // As the dialog leaves it: the member holds the new Agent's key
      const made = () => ({
        ...agents[0],
        id: 'agent-new',
        name: 'fresh-agent',
        workflows: [{ id: 'wf-new', name: 'Default' }],
      })
      const dialog = () => container.querySelector<HTMLElement>('[data-testid="create-agent"]')
      const unlockDialog = () => container.querySelector('[data-testid="unlock-keyring"]')

      test('is not offered to a member who may not make Agents', async () => {
        await mountAsAgent()
        expect(dialog()).toBeNull()
        expect(button('New Agent')).toBeUndefined()
      })

      test('is offered beside the label, for this organisation, with no setup steps', async () => {
        queries.GetAgents = { agents }
        await mount({
          organisations: [creator],
          session: pendingSession({ requestedType: 'agent' }),
        })
        expect(button('New Agent')).toBeTruthy()
        expect(dialog()!.dataset.organisation).toBe('org-1')
        expect(dialog()!.dataset.setupSteps).toBe('false')
        // At the plan's limit it shows nothing here, not an upgrade offer
        expect(dialog()!.dataset.upsell).toBe('false')
        // Opening it does not answer the request
        expect(button('New Agent').getAttribute('type')).toBe('button')
      })

      test.each([
        ['claude-code', 'claude_code'],
        ['codex', 'codex'],
        ['opencode', 'opencode'],
        ['cursor', ''],
        ['goose', ''],
        ['', ''],
      ])('opens on the AI tool the CLI reports: %s', async (aiTool, harness) => {
        queries.GetAgents = { agents }
        const session = pendingSession({ requestedType: 'agent' })
        session.client = { ...session.client, aiTool }
        await mount({ organisations: [creator], session })
        expect(dialog()!.dataset.harness).toBe(harness)
      })

      test('the new Agent and its Workflow are chosen, ready to approve', async () => {
        queries.GetAgents = { agents: [...agents, made()] }
        await mount({
          organisations: [creator],
          session: pendingSession({ requestedType: 'agent' }),
        })
        await click(button('New Agent'))
        expect(byId<HTMLSelectElement>('webauth-agent')!.value).toBe('agent-new')
        expect(byId<HTMLSelectElement>('webauth-workflow')!.value).toBe('wf-new')
        expect(button('Approve').disabled).toBe(false)
        expect(mutations.CreateAgentTokenOp).not.toHaveBeenCalled()
        await approve()
        expect(created()).toMatchObject({ agentId: 'agent-new', workflowId: 'wf-new' })
        expect(mutations.MintAgentTokenOp).not.toHaveBeenCalled()
      })

      test.each([
        ['New Agent', () => [...agents, made()]],
        ['Create Agent', () => []],
      ])(
        'with the keyring locked, %s asks for it first and opens the dialog once it is open',
        async (label, listed) => {
          queries.GetAgents = { agents: listed() }
          const session = pendingSession({ requestedType: 'agent' })
          await mount({ organisations: [creator], session, keyring: null })
          expect(unlockDialog()).toBeNull()

          await click(button(label))
          // The dialog that makes the Agent's key has not been opened
          expect(unlockDialog()!.getAttribute('data-organisation')).toBe('org-1')
          expect(byId<HTMLSelectElement>('webauth-agent')?.value ?? '').toBe('')

          queries.GetAgents = { agents: [...agents, made()] }
          await mount({ organisations: [creator], session, keyring: userKeyring })
          await act(async () => settle())
          expect(byId<HTMLSelectElement>('webauth-agent')!.value).toBe('agent-new')
          expect(byId<HTMLSelectElement>('webauth-workflow')!.value).toBe('wf-new')
          // Nothing was approved by unlocking
          expect(mutations.CreateAgentTokenOp).not.toHaveBeenCalled()
        }
      )

      test('choosing another organisation drops a new Agent that was waiting for the keyring', async () => {
        const globex = organisation({
          id: 'org-2',
          name: 'globex',
          memberId: 'member-2',
          role: creator.role,
        })
        const session = pendingSession({ requestedType: 'agent' })
        queries.GetAgents = { agents: [...agents, made()] }
        await mount({ organisations: [creator, globex], active: creator, session, keyring: null })
        await click(button('New Agent'))
        expect(unlockDialog()).toBeTruthy()

        await mount({ organisations: [creator, globex], active: globex, session, keyring: null })
        expect(unlockDialog()).toBeNull()
        await mount({
          organisations: [creator, globex],
          active: globex,
          session,
          keyring: userKeyring,
        })
        await act(async () => settle())
        expect(byId<HTMLSelectElement>('webauth-agent')!.value).toBe('')
      })

      test('with no Agents yet it is the one thing offered, in the middle', async () => {
        queries.GetAgents = { agents: [] }
        await mount({
          organisations: [creator],
          session: pendingSession({ requestedType: 'agent' }),
        })
        expect(text()).toContain('There are no Agents you can sign in as in this organisation.')
        expect(button('Create Agent')).toBeTruthy()
        expect(dialog()!.dataset.upsell).toBe('false')
        expect(button('New Agent')).toBeUndefined()
        expect(byId('webauth-agent')).toBeNull()
      })

      test('with no Agents and no right to make one, there is only the sentence', async () => {
        queries.GetAgents = { agents: [] }
        await mount({ session: pendingSession({ requestedType: 'agent' }) })
        expect(text()).toContain('There are no Agents you can sign in as in this organisation.')
        expect(dialog()).toBeNull()
      })
    })

    test('no link to an Agent until one is chosen', async () => {
      await mountAsAgent()
      expect(link('View Agent')).toBeUndefined()
    })

    test('the chosen Agent can be opened in a new tab, in its own organisation', async () => {
      await mountAsAgent()
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      const view = link('View Agent')!
      expect(view.getAttribute('href')).toBe('/acme/agents/agent-1')
      expect(view.getAttribute('target')).toBe('_blank')
      expect(view.getAttribute('rel')).toBe('noopener noreferrer')
      // Opening it does not answer the request
      expect(view.closest('button')).toBeNull()
      expect(mutations.CreateAgentTokenOp).not.toHaveBeenCalled()
    })

    test('choosing an Agent opens on its first Workflow, which can be changed', async () => {
      await mountAsAgent()
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      expect(byId<HTMLSelectElement>('webauth-workflow')!.value).toBe('wf-1')
      await setValue(byId<HTMLSelectElement>('webauth-workflow')!, 'wf-2')
      expect(button('Approve').disabled).toBe(false)
    })

    test("a member who holds the Agent's key makes the token in the browser, pinned to the device as the others are", async () => {
      await mountAsAgent()
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      await setValue(byId<HTMLSelectElement>('webauth-workflow')!, 'wf-2')
      const before = Date.now()
      await approve()

      expect(mutations.MintAgentTokenOp).not.toHaveBeenCalled()
      expect(mutations.CreateNewUserToken).not.toHaveBeenCalled()
      expect(mutations.CreateAgentTokenOp).toHaveBeenCalledTimes(1)
      const variables = created()
      expect(Object.keys(variables).sort()).toEqual([
        'agentId',
        'expiresAt',
        'identityKey',
        'name',
        'pinSessionId',
        'pinSessionKey',
        'signature',
        'tokenDigest',
        'workflowId',
        'wrappedKeyShare',
      ])
      expect(variables).toMatchObject({
        agentId: 'agent-1',
        workflowId: 'wf-2',
        name: 'nimish@Nimishs-MacBook-Pro',
        identityKey: await getUserKxPublicKey(agentKeyring.publicKey),
        // The request and the key from the link, never ones the backend names
        pinSessionId: SESSION_ID,
        pinSessionKey: cli.linkKey,
      })
      expect(Date.parse(variables.expiresAt)).toBeGreaterThanOrEqual(before + DAY * 1000)
      expect(variables.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/)

      // The CLI is sealed the token made here: the backend was sent only its digest, signed by
      // the Agent's key for the chosen Workflow
      const { payload } = submitted()
      expect(Object.keys(payload).sort()).toEqual(['lifetime', 'pinned', 'pss'])
      expect(payload.pinned).toBe(true)
      const token = await open(payload.pss)
      const [prefix, version, value, identityKey, share, wrapKey] = token.split(':')
      expect([prefix, version, identityKey]).toEqual(['pss_agent', 'v1', variables.identityKey])
      expect(variables.tokenDigest).toBe(
        _sodium.to_hex(_sodium.crypto_generichash(32, _sodium.from_string(value), null))
      )
      expect(
        _sodium.crypto_sign_verify_detached(
          _sodium.from_hex(variables.signature),
          _sodium.from_string(
            `wf-2:${variables.tokenDigest}:${variables.identityKey}:${variables.wrappedKeyShare}`
          ),
          _sodium.from_hex(agentKeyring.publicKey)
        )
      ).toBe(true)
      const sent = JSON.stringify([
        variables,
        mutations.SubmitWebAuthTokenOp.mock.calls[0][0].variables,
      ])
      for (const secret of [value, share, wrapKey]) expect(sent).not.toContain(secret)
      expect(onDone.mock.calls[0][0]).toMatchObject({
        kind: 'agent',
        signedInAs: 'Deploy Agent',
        workflow: 'Releases',
        pinnedTo: "Pinned to Nimish's MacBook Pro",
      })
    })

    test('the server makes the token when it holds the key and the member does not', async () => {
      await mountAsAgent({}, [serverKept])
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-4')
      await approve()

      expect(mutations.CreateAgentTokenOp).not.toHaveBeenCalled()
      expect(mutations.MintAgentTokenOp).toHaveBeenCalledTimes(1)
      const { variables } = mutations.MintAgentTokenOp.mock.calls[0][0]
      expect(Object.keys(variables).sort()).toEqual([
        'agentId',
        'expiresAt',
        'name',
        'pinSessionId',
        'pinSessionKey',
        'workflowId',
      ])
      expect(variables).toMatchObject({
        agentId: 'agent-4',
        workflowId: 'wf-4',
        pinSessionId: SESSION_ID,
        pinSessionKey: cli.linkKey,
      })
      expect(await open(submitted().payload.pss)).toBe('pss_agent:v1:minted')
      expect(onDone.mock.calls[0][0]).toMatchObject({ kind: 'agent', signedInAs: 'Server Agent' })
    })

    test('the browser makes it when the member and the server both hold the key', async () => {
      await mountAsAgent({}, [{ ...agents[0], serverSideKeyManagementEnabled: true }])
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      await approve()

      expect(mutations.CreateAgentTokenOp).toHaveBeenCalledTimes(1)
      expect(mutations.MintAgentTokenOp).not.toHaveBeenCalled()
    })

    test('with the pin unticked, or no device key, the Agent token is not pinned', async () => {
      await mountAsAgent()
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      await click(pinBox()!)
      await approve()
      expect(Object.keys(created()).sort()).toEqual([
        'agentId',
        'expiresAt',
        'identityKey',
        'name',
        'signature',
        'tokenDigest',
        'workflowId',
        'wrappedKeyShare',
      ])
      expect(submitted().payload.pinned).toBe(false)
      expect(onDone.mock.calls[0][0].pinnedTo).toBeNull()
    })

    test('offline access cannot be chosen for an Agent token', async () => {
      await mountAsAgent()
      expect(offlineBox()!.disabled).toBe(true)
      expect(offlineBox()!.getAttribute('aria-checked')).toBe('false')
      const box = container.querySelector<HTMLElement>('[data-testid="webauth-offline"]')!
      expect(box.textContent).toContain('Not available for an Agent token.')
      await click(box)
      expect(offlineBox()!.getAttribute('aria-checked')).toBe('false')
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      await approve()
      expect(created()).not.toHaveProperty('offlineAccess')
    })

    test('an Agent login from a CLI with no device key has no pin box', async () => {
      queries.GetAgents = { agents }
      await mount({ session: pendingSession({ requestedType: 'agent', device: null }) })
      expect(pinBox()).toBeNull()
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      await approve()
      expect(created().pinSessionId).toBeUndefined()
      expect(submitted().payload.pinned).toBe(false)
    })

    test('Never makes a token without an expiry', async () => {
      await mountAsAgent()
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      await setValue(byId<HTMLSelectElement>('webauth-expiry')!, '0')
      await approve()
      expect(created().expiresAt).toBeNull()
    })

    test('a token made in the browser that the CLI never got is revoked', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue(refusal('No'))
      await mountAsAgent()
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      await approve()
      expect(mutations.RevokeAgentTokenOp).toHaveBeenCalledWith({ variables: { tokenId: 'agt-2' } })
      expect(onDone).not.toHaveBeenCalled()
    })

    test('a token made by the server that the CLI never got is revoked', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue(refusal('No'))
      await mountAsAgent({}, [serverKept])
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-4')
      await approve()
      expect(mutations.RevokeAgentTokenOp).toHaveBeenCalledWith({ variables: { tokenId: 'agt-1' } })
    })

    test('a token the backend did not record is not handed to the CLI', async () => {
      mutations.CreateAgentTokenOp.mockResolvedValue({ data: { createAgentToken: null } })
      await mountAsAgent()
      await setValue(byId<HTMLSelectElement>('webauth-agent')!, 'agent-1')
      await approve()
      expect(mutations.SubmitWebAuthTokenOp).not.toHaveBeenCalled()
      expect(mutations.RevokeAgentTokenOp).not.toHaveBeenCalled()
      expect(onDone).not.toHaveBeenCalled()
    })

    test('a member who may not make Agent tokens is told so', async () => {
      const limited = organisation({
        role: { name: 'Developer', description: '', color: '', permissions: permissions(false) },
      })
      queries.GetAgents = { agents }
      await mount({
        organisations: [limited],
        session: pendingSession({ requestedType: 'agent' }),
      })
      expect(text()).toContain('You do not have permission to make Agent tokens')
      expect(byId('webauth-agent')).toBeNull()
      expect(button('Approve').disabled).toBe(true)
      expect(useQuery).toHaveBeenCalledWith('GetAgents', expect.objectContaining({ skip: true }))
    })

    test('says so when there are none', async () => {
      queries.GetAgents = { agents: [] }
      await mount({ session: pendingSession({ requestedType: 'agent' }) })
      expect(text()).toContain('There are no Agents you can sign in as')
    })
  })

  describe('when the backend refuses', () => {
    test('a submit that fails deletes the token that was just made', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue(refusal('No'))
      await mount()
      await approve()
      expect(mutations.RevokeUserToken).toHaveBeenCalledWith({ variables: { tokenId: 'pat-1' } })
      expect(onDone).not.toHaveBeenCalled()
    })

    test('a submit that answers without ok is a failure too', async () => {
      mutations.SubmitWebAuthTokenOp.mockResolvedValue({
        data: { submitWebAuthToken: { ok: false } },
      })
      await mount()
      await approve()
      expect(mutations.RevokeUserToken).toHaveBeenCalledWith({ variables: { tokenId: 'pat-1' } })
      expect(onDone).not.toHaveBeenCalled()
      expect(onEnded).toHaveBeenCalledWith('invalid')
    })

    test('a pending request that refuses the sealed token: the link is not valid', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue(refusal('No'))
      await mount()
      await approve()
      expect(recheck).toHaveBeenCalledTimes(1)
      expect(onEnded).toHaveBeenCalledWith('invalid')
      expect(toast.error).not.toHaveBeenCalled()
    })

    test('a wrong key is caught when the pinned token is made, and no token is left', async () => {
      mutations.CreateNewUserToken.mockRejectedValue(
        refusal('This link is not valid.', 'WEBAUTH_LINK_INVALID')
      )
      await mount()
      await approve()
      expect(mutations.SubmitWebAuthTokenOp).not.toHaveBeenCalled()
      expect(mutations.RevokeUserToken).not.toHaveBeenCalled()
      expect(onEnded).toHaveBeenCalledWith('invalid')
    })

    test.each([
      ['expired', 'expired'],
      ['denied', 'denied'],
      ['complete', 'complete'],
    ])('a request that turned out %s says so', async (state, shown) => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue(refusal('No'))
      recheck.mockResolvedValue(state)
      await mount()
      await approve()
      expect(onEnded).toHaveBeenCalledWith(shown)
      expect(mutations.RevokeUserToken).toHaveBeenCalled()
    })

    test('a request in its last second is expired, not a bad link', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue(
        refusal('This login request has expired.', 'WEBAUTH_EXPIRED')
      )
      await mount()
      await approve()
      expect(onEnded).toHaveBeenCalledWith('expired')
    })

    test("no token is made when the request's key is not the one in the link", async () => {
      const swapped = await newLoginKeyPair()
      await mount({ session: pendingSession({ publicKey: swapped.publicKey }) })
      await approve()
      expect(mutations.CreateNewUserToken).not.toHaveBeenCalled()
      expect(mutations.SubmitWebAuthTokenOp).not.toHaveBeenCalled()
      expect(onEnded).toHaveBeenCalledWith('invalid')
      expect(onDone).not.toHaveBeenCalled()
    })

    test.each([
      ['missing', null],
      ['empty', ''],
      ['the key of the login before this one', 'ab'.repeat(32)],
    ])("no token is made when the request's key is %s", async (_name, publicKey) => {
      await mount({ session: pendingSession({ publicKey }) })
      await approve()
      expect(mutations.CreateNewUserToken).not.toHaveBeenCalled()
      expect(mutations.SubmitWebAuthTokenOp).not.toHaveBeenCalled()
      expect(onEnded).toHaveBeenCalledWith('invalid')
    })

    test('a token that could not be made leaves the form up, with the reason', async () => {
      mutations.CreateNewUserToken.mockRejectedValue(
        refusal("You don't have permission to perform this action")
      )
      await mount()
      await approve()
      expect(toast.error).toHaveBeenCalledWith("You don't have permission to perform this action")
      expect(onEnded).not.toHaveBeenCalled()
      expect(onDone).not.toHaveBeenCalled()
      expect(mutations.SubmitWebAuthTokenOp).not.toHaveBeenCalled()
      expect(button('Approve').disabled).toBe(false)
    })

    test('a backend that could not be reached is tried again, not called a bad link', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue({
        graphQLErrors: [],
        networkError: { message: 'Failed to fetch' },
      })
      await mount()
      await approve()
      expect(mutations.RevokeUserToken).toHaveBeenCalledWith({ variables: { tokenId: 'pat-1' } })
      expect(toast.error).toHaveBeenCalledWith('The Console could not be reached. Try again.')
      expect(onEnded).not.toHaveBeenCalled()
      expect(onDone).not.toHaveBeenCalled()
    })

    test('an answer lost on the way back does not cost the CLI its token', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue({
        graphQLErrors: [],
        networkError: { message: 'Failed to fetch' },
      })
      recheck.mockResolvedValue('complete')
      await mount()
      await approve()
      expect(mutations.RevokeUserToken).not.toHaveBeenCalled()
      expect(onDone.mock.calls[0][0]).toMatchObject({ result: 'approved' })
    })

    test('a token that cannot be removed is named, so the user can delete it', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue(refusal('No'))
      mutations.RevokeUserToken.mockRejectedValue(refusal('Nope'))
      await mount()
      await approve()
      expect((toast.warning as jest.Mock).mock.calls[0][0]).toContain('nimish@Nimishs-MacBook-Pro')
      expect(onEnded).toHaveBeenCalledWith('invalid')
    })

    test('a session that ended goes back through sign-in', async () => {
      mutations.CreateNewUserToken.mockRejectedValue({
        graphQLErrors: [],
        networkError: {
          statusCode: 403,
          message: 'Response not successful: Received status code 403',
        },
      })
      await mount()
      await approve()
      expect(onSignedOut).toHaveBeenCalledTimes(1)
      expect(recheck).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalled()
    })

    test('a request that cannot be checked again is tried again', async () => {
      mutations.SubmitWebAuthTokenOp.mockRejectedValue(refusal('No'))
      recheck.mockResolvedValue(null)
      await mount()
      await approve()
      expect(toast.error).toHaveBeenCalledWith(
        'This login request could not be checked. Try again.'
      )
      expect(onEnded).not.toHaveBeenCalled()
    })
  })

  describe('denying', () => {
    test('tells the backend, with the link key, and says it is done', async () => {
      await mount()
      await click(button('Deny'))
      expect(mutations.DenyWebAuthSessionOp).toHaveBeenCalledTimes(1)
      expect(mutations.DenyWebAuthSessionOp.mock.calls[0][0].variables).toEqual({
        sessionId: SESSION_ID,
        linkKey: cli.linkKey,
      })
      expect(onDone).toHaveBeenCalledWith({ result: 'denied' })
      expect(mutations.CreateNewUserToken).not.toHaveBeenCalled()
      expect(mutations.SubmitWebAuthTokenOp).not.toHaveBeenCalled()
    })

    test('needs no keyring', async () => {
      await mount({ keyring: null })
      await click(button('Deny'))
      expect(onDone).toHaveBeenCalledWith({ result: 'denied' })
    })

    test('a pending request that refuses to be denied: the link is not valid', async () => {
      mutations.DenyWebAuthSessionOp.mockRejectedValue(refusal('No'))
      await mount()
      await click(button('Deny'))
      expect(onDone).not.toHaveBeenCalled()
      expect(onEnded).toHaveBeenCalledWith('invalid')
    })

    test('one already approved elsewhere says so', async () => {
      mutations.DenyWebAuthSessionOp.mockRejectedValue(
        refusal('This login request has already been approved.', 'WEBAUTH_ALREADY_APPROVED')
      )
      await mount()
      await click(button('Deny'))
      expect(onEnded).toHaveBeenCalledWith('complete')
    })
  })
})
