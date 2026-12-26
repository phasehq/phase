import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useLazyQuery, useMutation, useQuery } from '@apollo/client'
import _sodium from 'libsodium-wrappers-sumo'
import { toast } from 'react-toastify'
import { RoleSelector } from '@/app/[team]/access/members/_components/RoleSelector'
import { KeyringContext } from '@/contexts/keyringContext'
import { organisationContext } from '@/contexts/organisationContext'
import { OrganisationKeyring } from '@/utils/crypto'
import { updateServiceAccountHandlers } from '@/utils/crypto/service-accounts'

const mockUpdateAgentHandlers = jest.fn()

jest.mock('@/graphql/queries/organisation/getOrganisationMembers.gql', () => ({
  __esModule: true,
  default: 'GetOrganisationMembers',
}))
jest.mock('@/graphql/queries/getApps.gql', () => ({ __esModule: true, default: 'GetApps' }))
jest.mock('@/graphql/queries/secrets/getAppEnvironments.gql', () => ({
  GetAppEnvironments: 'GetAppEnvironments',
}))
jest.mock('@/graphql/queries/secrets/getEnvironmentKey.gql', () => ({
  GetEnvironmentKey: 'GetEnvironmentKey',
}))
jest.mock('@/graphql/mutations/organisation/updateOrgMemberRole.gql', () => ({
  __esModule: true,
  default: 'UpdateMemberRole',
}))
jest.mock('@/graphql/mutations/apps/addAppMember.gql', () => ({
  __esModule: true,
  default: 'AddMemberToApp',
}))
jest.mock('@/graphql/queries/organisation/getRoles.gql', () => ({ GetRoles: 'GetRoles' }))
jest.mock('@/utils/crypto/service-accounts', () => ({
  updateServiceAccountHandlers: jest.fn().mockResolvedValue('Success'),
}))
jest.mock('@/hooks/useAgentKeys', () => ({
  useUpdateAgentHandlers: () => mockUpdateAgentHandlers,
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useLazyQuery: jest.fn(),
  useMutation: jest.fn(),
  useQuery: jest.fn(),
}))
jest.mock('react-toastify', () => ({
  toast: {
    loading: jest.fn(() => 'toast-1'),
    update: jest.fn(),
    dismiss: jest.fn(),
    error: jest.fn(),
  },
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof React>('react')
    .createContext({ activeOrganisation: null }),
}))
jest.mock('@/contexts/keyringContext', () => ({
  KeyringContext: jest
    .requireActual<typeof React>('react')
    .createContext({ keyring: null, setKeyring: () => {} }),
}))
jest.mock('@/components/users/RoleLabel', () => ({
  RoleLabel: ({ role }: { role: { name: string } }) => <span>{role.name}</span>,
}))
// A list of plain buttons: choosing a role is one click
jest.mock('@headlessui/react', () => {
  const ReactModule = jest.requireActual<typeof React>('react')
  const Choose = ReactModule.createContext<(role: unknown) => void>(() => {})
  const Listbox = ({ children, onChange }: any) => (
    <Choose.Provider value={onChange}>{children({ open: true })}</Choose.Provider>
  )
  Listbox.Button = function ListboxButton({ children }: any) {
    return <>{children}</>
  }
  Listbox.Options = function ListboxOptions({ children }: any) {
    return <div>{children}</div>
  }
  return { Listbox, Transition: ({ children }: any) => <>{children}</>, mockChoose: Choose }
})
jest.mock('@/components/access/AssignableRoleOption', () => {
  const ReactModule = jest.requireActual<typeof React>('react')
  return {
    AssignableRoleOption: ({ option }: { option: { name: string } }) => {
      const choose = ReactModule.useContext(jest.requireMock('@headlessui/react').mockChoose) as (
        role: unknown
      ) => void
      return (
        <button type="button" data-role={option.name} onClick={() => choose(option)}>
          {option.name}
        </button>
      )
    },
  }
})
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const permissions = (globalAccess: boolean) =>
  JSON.stringify({
    permissions: globalAccess
      ? { Members: ['read', 'update'], Roles: ['read'], Apps: ['read'] }
      : {},
    app_permissions: {},
    agent_permissions: {},
    global_access: globalAccess,
  })
const role = (name: string, globalAccess: boolean) => ({
  id: `role-${name.toLowerCase()}`,
  name,
  permissions: permissions(globalAccess),
})
const owner = role('Owner', true)
const admin = role('Admin', true)
const developer = role('Developer', false)
const manager = role('Manager', false)

const newMemberKeyring = (): OrganisationKeyring => {
  const signing = _sodium.crypto_sign_keypair()
  return {
    publicKey: _sodium.to_hex(signing.publicKey),
    privateKey: _sodium.to_hex(signing.privateKey),
    symmetricKey: '00'.repeat(32),
  }
}

describe("changing a member's role", () => {
  let container: HTMLDivElement
  let root: Root
  let me: OrganisationKeyring
  let them: OrganisationKeyring
  let updateRole: jest.Mock
  const order: string[] = []

  beforeAll(async () => {
    await _sodium.ready
    me = newMemberKeyring()
    them = newMemberKeyring()
  })

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    order.length = 0
    updateRole = jest.fn(async () => {
      order.push('role')
      return {}
    })
    mockUpdateAgentHandlers.mockReset()
    mockUpdateAgentHandlers.mockImplementation(async () => {
      order.push('agent keys')
      return { skipped: [] }
    })
    ;(useQuery as jest.Mock).mockImplementation((document) =>
      document === 'GetRoles'
        ? { data: { roles: [owner, admin, developer, manager] }, loading: false }
        : { data: { apps: [] } }
    )
    ;(useLazyQuery as jest.Mock).mockImplementation(() => [jest.fn()])
    ;(useMutation as jest.Mock).mockImplementation((document) => [
      document === 'UpdateMemberRole' ? updateRole : jest.fn(),
    ])
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const NOT_SHARED =
    'The role was updated, but the Agent keys could not be shared. Choose the role again to retry.'
  // What the toast that started as "Updating role..." ends up saying
  const reported = () => (toast.update as jest.Mock).mock.calls.map(([, options]) => options.render)
  const shownRole = () => container.querySelector('span')!.textContent

  const choose = async (name: string) => {
    await act(async () => {
      root.render(
        <organisationContext.Provider
          value={{ activeOrganisation: { id: 'org-1', role: owner } } as never}
        >
          <KeyringContext.Provider value={{ keyring: me, setKeyring: () => {} }}>
            <RoleSelector
              member={
                {
                  id: 'member-them',
                  identityKey: them.publicKey,
                  role: developer,
                  self: false,
                } as never
              }
              organisationId="org-1"
            />
          </KeyringContext.Provider>
        </organisationContext.Provider>
      )
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`button[data-role="${name}"]`)!.click()
      for (let turn = 0; turn < 20; turn += 1)
        await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  test('a member made an Admin is given the Agent keys, once the role is updated', async () => {
    await choose('Admin')

    expect(mockUpdateAgentHandlers).toHaveBeenCalledTimes(1)
    expect(mockUpdateAgentHandlers).toHaveBeenCalledWith('org-1')
    // The server lists who should hold each key under the new role
    expect(order).toEqual(['role', 'agent keys'])
    expect(reported()).toEqual(['Updated role!'])
    expect(shownRole()).toBe('Admin')
  })

  test('a role without global access shares no Agent key', async () => {
    await choose('Manager')

    expect(updateRole).toHaveBeenCalledTimes(1)
    expect(mockUpdateAgentHandlers).not.toHaveBeenCalled()
    expect(reported()).toEqual(['Updated role!'])
  })

  test('Agent keys the server did not take are reported, and the member keeps the role', async () => {
    mockUpdateAgentHandlers.mockRejectedValue(new Error('No'))

    await choose('Admin')

    expect(updateRole).toHaveBeenCalledTimes(1)
    expect(mockUpdateAgentHandlers).toHaveBeenCalledTimes(1)
    expect(reported()).toEqual([NOT_SHARED])
    expect(toast.error).not.toHaveBeenCalled()
    expect(shownRole()).toBe('Admin')
  })

  test('a copy that does not open is reported, and the member keeps the role', async () => {
    mockUpdateAgentHandlers.mockResolvedValue({ skipped: ['agent-broken'] })

    await choose('Admin')

    expect(reported()).toEqual([NOT_SHARED])
    expect(shownRole()).toBe('Admin')
  })

  test('no Agent key is shared when the role is not changed', async () => {
    updateRole.mockRejectedValue(new Error('Not allowed'))

    await choose('Manager')

    expect(mockUpdateAgentHandlers).not.toHaveBeenCalled()
    expect(updateServiceAccountHandlers).not.toHaveBeenCalled()
    expect(shownRole()).toBe('Developer')
  })
})
