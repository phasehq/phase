import React, { act, Suspense } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import axios from 'axios'
import { useMutation } from '@apollo/client'
import LegacyWebAuthPage from '@/app/webauth/[requestCode]/page'
import { organisationContext } from '@/contexts/organisationContext'
import { generateUserToken } from '@/utils/crypto'

jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useMutation: jest.fn(),
}))
jest.mock('@/graphql/mutations/users/createUserToken.gql', () => ({
  CreateNewUserToken: 'create-user-token',
}))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@/contexts/organisationContext', () => {
  const { createContext } = jest.requireActual('react')
  return { organisationContext: createContext({ organisations: null }) }
})
jest.mock('@/contexts/userContext', () => ({
  useSession: () => ({ data: { user: { email: 'ada@example.invalid' } } }),
  useUser: () => ({ user: null }),
}))
jest.mock('@/components/layout/OnboardingNavbar', () => () => null)
jest.mock('@/components/users/RoleLabel', () => ({ RoleLabel: () => null }))
jest.mock('@/components/dashboard/CliCommand', () => {
  const React = require('react')
  return {
    CliCommand: ({ command }: { command: string }) =>
      React.createElement('code', { 'data-testid': 'cli-command' }, command),
  }
})
// A trusted device, so the sudo password is already filled in
jest.mock('@/utils/localStorage', () => ({ getDevicePassword: () => 'a stored sudo password' }))
jest.mock('@/utils/crypto', () => ({
  decodeb64string: async (value: string) => Buffer.from(value, 'base64').toString('utf8'),
  getKeyring: jest.fn(async () => ({ publicKey: 'pk', privateKey: 'sk', symmetricKey: 'k' })),
  getUserKxPublicKey: jest.fn(async () => 'kx-public'),
  getUserKxPrivateKey: jest.fn(async () => 'kx-private'),
  generateUserToken: jest.fn(async (organisationId: string, _keys: unknown, name: string) => ({
    pssUser: 'pss_user:v1:token',
    mutationPayload: { orgId: organisationId, name },
  })),
  encryptAsymmetric: jest.fn(async (value: string) => `sealed(${value})`),
}))
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }))
jest.mock('react-toastify', () => ({
  toast: {
    promise: jest.fn((promise: Promise<unknown>) => promise),
    info: jest.fn(),
    error: jest.fn(),
  },
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const Page = LegacyWebAuthPage as unknown as React.FC<{
  params: Promise<{ requestCode: string }>
}>

const PUBLIC_KEY = 'ab'.repeat(32)
const organisation = { id: 'org-1', name: 'Acme', memberId: 'member-1', role: { name: 'Owner' } }

describe('the login page of older CLIs', () => {
  let container: HTMLDivElement
  let root: Root
  const createUserToken = jest.fn()
  const setActiveOrganisation = jest.fn()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    ;(useMutation as jest.Mock).mockReturnValue([createUserToken])
    createUserToken.mockResolvedValue({ data: { createUserToken: { ok: true } } })
    ;(axios.post as jest.Mock).mockResolvedValue({ status: 200 })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
  }

  // What a released CLI puts in the link: port, public key and token name, joined with hyphens
  const visit = async (tokenName: string) => {
    const requestCode = encodeURIComponent(
      Buffer.from(`8080-${PUBLIC_KEY}-${tokenName}`).toString('base64')
    )
    await act(async () => {
      root.render(
        <organisationContext.Provider
          value={{
            organisations: [organisation as any],
            activeOrganisation: organisation as any,
            setActiveOrganisation,
            loading: false,
          }}
        >
          <Suspense fallback={null}>
            <Page params={Promise.resolve({ requestCode })} />
          </Suspense>
        </organisationContext.Provider>
      )
    })
    await settle()
  }

  const logIn = async () => {
    const form = container.querySelector('form')!
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await settle()
  }

  const nameSent = () => (generateUserToken as jest.Mock).mock.calls[0][2]

  const commands = () =>
    Array.from(container.querySelectorAll('[data-testid="cli-command"]')).map(
      (item) => item.textContent
    )

  test('a short name stays whole', async () => {
    await visit('nimish@Nimishs-MacBook-Pro.local')
    await logIn()

    expect(nameSent()).toBe('nimish@Nimishs-MacBook-Pro.local')
    expect(axios.post).toHaveBeenCalledWith('http://127.0.0.1:8080', {
      email: 'sealed(ada@example.invalid)',
      pss: 'sealed(pss_user:v1:token)',
    })
    expect(container.textContent).toContain('CLI Authentication complete')
  })

  test('a long user@hostname is cut to 64 characters, with its hyphens kept', async () => {
    const name = 'nimish@' + 'build-runner-'.repeat(6) + 'box.local'
    await visit(name)
    await logIn()

    expect(nameSent()).toBe(name.slice(0, 64))
    expect(nameSent()).toContain('build-runner-build')
    expect(container.textContent).toContain('CLI Authentication complete')
  })

  test('a long name is cut without splitting an emoji', async () => {
    await visit('a' + '\u{1F680}'.repeat(33))
    await logIn()

    expect(nameSent()).toBe('a' + '\u{1F680}'.repeat(31))
    expect(container.textContent).toContain('CLI Authentication complete')
  })

  test.each([
    ['refused', () => createUserToken.mockRejectedValue(new Error('value too long'))],
    ['answered without a token', () => createUserToken.mockResolvedValue({ data: null })],
    [
      'answered not ok',
      () => createUserToken.mockResolvedValue({ data: { createUserToken: { ok: false } } }),
    ],
  ])('a token request that is %s ends in the failure screen', async (_, answer) => {
    answer()
    await visit('nimish@build-box')
    await logIn()

    expect(container.textContent).toContain('CLI Authentication failed')
    expect(axios.post).not.toHaveBeenCalled()
    expect(container.querySelector('form')).toBeNull()
    expect(commands()).toEqual(['auth --mode token'])
    expect(container.textContent).toContain(
      'paste a Personal Access Token (PAT). Create one in Access → Authentication.'
    )
  })

  test('a token the CLI did not take is offered for pasting', async () => {
    ;(axios.post as jest.Mock).mockRejectedValue(new Error('connection refused'))
    await visit('nimish@build-box')
    await logIn()

    expect(container.textContent).toContain('CLI Authentication failed')
    expect(commands()).toEqual(['auth --mode token', 'pss_user:v1:token'])
    expect(container.textContent).toContain('paste your Personal Access Token (PAT):')
  })

  describe('the way out', () => {
    const wayOut = () => container.querySelector<HTMLAnchorElement>('a[href="/Acme"]')

    test('the complete screen leads to the organisation the login was made in', async () => {
      await visit('nimish@build-box')
      await logIn()

      expect(container.textContent).toContain('CLI Authentication complete')
      expect(setActiveOrganisation).toHaveBeenCalledWith(organisation)
      expect(wayOut()?.textContent).toBe('Go to Acme')
    })

    test('so does the failure screen', async () => {
      ;(axios.post as jest.Mock).mockRejectedValue(new Error('connection refused'))
      await visit('nimish@build-box')
      await logIn()

      expect(container.textContent).toContain('CLI Authentication failed')
      expect(wayOut()).toBeTruthy()
    })

    test('and the screen of a link that is not valid', async () => {
      await visit('')

      expect(container.textContent).toContain('This authentication link is invalid.')
      expect(wayOut()).toBeTruthy()
      expect(setActiveOrganisation).not.toHaveBeenCalled()
    })
  })
})
