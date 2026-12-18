import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useLazyQuery, useMutation, useQuery } from '@apollo/client'
import _sodium from 'libsodium-wrappers-sumo'
import { toast } from 'react-toastify'
import { RoleSelector } from '@/app/[team]/access/members/_components/RoleSelector'
import { KeyringContext } from '@/contexts/keyringContext'
import { organisationContext } from '@/contexts/organisationContext'
import { OrganisationKeyring } from '@/utils/crypto'
import {
  AgentKeyring,
  newAgentKeyring,
  unwrapAgentKeyring,
  wrapAgentKeyring,
} from '@/utils/crypto/agents'
import { updateServiceAccountHandlers } from '@/utils/crypto/service-accounts'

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
jest.mock('@/graphql/queries/agents/getAgents.gql', () => ({ GetAgents: 'GetAgents' }))
jest.mock('@/graphql/mutations/agents/manageAgents.gql', () => ({
  UpdateAgentHandlersOp: 'UpdateAgentHandlersOp',
}))
jest.mock('@/utils/crypto/service-accounts', () => ({
  updateServiceAccountHandlers: jest.fn().mockResolvedValue('Success'),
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
  let deployAgent: AgentKeyring
  let reviewAgent: AgentKeyring
  let heldAgents: unknown[]
  let getAgents: jest.Mock
  let updateRole: jest.Mock
  let updateAgentHandlers: jest.Mock
  const order: string[] = []

  beforeAll(async () => {
    await _sodium.ready
    me = newMemberKeyring()
    them = newMemberKeyring()
    deployAgent = await newAgentKeyring()
    reviewAgent = await newAgentKeyring()
    heldAgents = [
      {
        id: 'agent-deploy',
        identityKey: deployAgent.publicKey,
        wrappedKeyring: await wrapAgentKeyring(deployAgent, me.publicKey),
      },
      // Its key is held by the server only: the active user has no copy to pass on
      { id: 'agent-server', wrappedKeyring: null },
      {
        id: 'agent-review',
        identityKey: reviewAgent.publicKey,
        wrappedKeyring: await wrapAgentKeyring(reviewAgent, me.publicKey),
      },
      null,
    ]
  })

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    order.length = 0
    getAgents = jest.fn().mockResolvedValue({ data: { agents: heldAgents } })
    updateRole = jest.fn(async () => {
      order.push('role')
      return {}
    })
    updateAgentHandlers = jest.fn(async () => {
      order.push('agent keys')
      return { data: { updateAgentHandlers: { ok: true } } }
    })
    ;(useQuery as jest.Mock).mockImplementation((document) =>
      document === 'GetRoles'
        ? { data: { roles: [owner, admin, developer, manager] }, loading: false }
        : { data: { apps: [] } }
    )
    ;(useLazyQuery as jest.Mock).mockImplementation((document) => [
      document === 'GetAgents' ? getAgents : jest.fn(),
    ])
    ;(useMutation as jest.Mock).mockImplementation((document) => [
      document === 'UpdateMemberRole'
        ? updateRole
        : document === 'UpdateAgentHandlersOp'
          ? updateAgentHandlers
          : jest.fn(),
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

  test('a member made an Admin is given every Agent key the active user holds, in one call', async () => {
    await choose('Admin')

    expect(getAgents).toHaveBeenCalledWith({
      variables: { organisationId: 'org-1' },
      fetchPolicy: 'network-only',
    })
    expect(updateAgentHandlers).toHaveBeenCalledTimes(1)
    const { organisationId, handlers } = updateAgentHandlers.mock.calls[0][0].variables
    expect(organisationId).toBe('org-1')
    expect(handlers.map((handler: any) => [handler.agentId, handler.memberId])).toEqual([
      ['agent-deploy', 'member-them'],
      ['agent-review', 'member-them'],
    ])
    // Each copy opens for the promoted member, and no longer for the one who made it
    expect(
      await unwrapAgentKeyring(handlers[0].wrappedKeyring, them, deployAgent.publicKey)
    ).toEqual(deployAgent)
    expect(
      await unwrapAgentKeyring(handlers[1].wrappedKeyring, them, reviewAgent.publicKey)
    ).toEqual(reviewAgent)
    await expect(
      unwrapAgentKeyring(handlers[0].wrappedKeyring, me, deployAgent.publicKey)
    ).rejects.toBeDefined()
    // The role comes first: a copy goes only to a member who can already reach the Agent
    expect(order).toEqual(['role', 'agent keys'])
    expect(reported()).toEqual(['Updated role!'])
  })

  test('a failed read of the Agents is reported, and the member stays an Admin', async () => {
    getAgents.mockResolvedValue({ data: undefined, error: new Error('Network error') })

    await choose('Admin')

    expect(updateRole).toHaveBeenCalledTimes(1)
    expect(updateAgentHandlers).not.toHaveBeenCalled()
    expect(reported()).toEqual([NOT_SHARED])
    expect(toast.error).not.toHaveBeenCalled()
    expect(shownRole()).toBe('Admin')
  })

  test('Agent keys the server did not take are reported, and the member stays an Admin', async () => {
    updateAgentHandlers.mockRejectedValue(new Error('No'))

    await choose('Admin')

    expect(updateRole).toHaveBeenCalledTimes(1)
    expect(updateAgentHandlers).toHaveBeenCalledTimes(1)
    expect(reported()).toEqual([NOT_SHARED])
    expect(toast.error).not.toHaveBeenCalled()
    expect(shownRole()).toBe('Admin')
  })

  test('a copy that does not open is reported, and the others are still shared', async () => {
    getAgents.mockResolvedValue({
      data: {
        agents: [
          heldAgents[0],
          // Sealed to someone else: the active user cannot open it
          {
            id: 'agent-broken',
            wrappedKeyring: await wrapAgentKeyring(deployAgent, them.publicKey),
          },
          heldAgents[2],
        ],
      },
    })

    await choose('Admin')

    const { handlers } = updateAgentHandlers.mock.calls[0][0].variables
    expect(handlers.map((handler: any) => handler.agentId)).toEqual([
      'agent-deploy',
      'agent-review',
    ])
    expect(
      await unwrapAgentKeyring(handlers[1].wrappedKeyring, them, reviewAgent.publicKey)
    ).toEqual(reviewAgent)
    expect(reported()).toEqual([NOT_SHARED])
    expect(shownRole()).toBe('Admin')
  })

  test('a role without global access is given no Agent keys', async () => {
    await choose('Manager')

    expect(updateRole).toHaveBeenCalledTimes(1)
    expect(getAgents).not.toHaveBeenCalled()
    expect(updateAgentHandlers).not.toHaveBeenCalled()
    expect(updateServiceAccountHandlers).not.toHaveBeenCalled()
  })

  test('with no Agent key to pass on, nothing is sent', async () => {
    getAgents.mockResolvedValue({
      data: { agents: [{ id: 'agent-server', wrappedKeyring: null }] },
    })

    await choose('Admin')

    expect(updateRole).toHaveBeenCalledTimes(1)
    expect(updateAgentHandlers).not.toHaveBeenCalled()
  })
})
