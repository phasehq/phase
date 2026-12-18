import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { toast } from 'react-toastify'
import { ManageRoleDialog } from '@/components/access/ManageRoleDialog'
import { organisationContext } from '@/contexts/organisationContext'
import { updateServiceAccountHandlers } from '@/utils/crypto/service-accounts'

const mockUpdateRole = jest.fn()
const mockUpdateAgentHandlers = jest.fn()

jest.mock('@/graphql/queries/organisation/getRoles.gql', () => ({ GetRoles: 'GetRoles' }))
jest.mock('@/graphql/mutations/access/updateRole.gql', () => ({ UpdateRole: 'UpdateRole' }))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useMutation: () => [mockUpdateRole, { loading: false }],
}))
jest.mock('@/utils/crypto/service-accounts', () => ({
  updateServiceAccountHandlers: jest.fn().mockResolvedValue('Success'),
}))
jest.mock('@/hooks/useAgentKeys', () => ({
  useUpdateAgentHandlers: () => mockUpdateAgentHandlers,
}))
jest.mock('react-toastify', () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof React>('react')
    .createContext({ activeOrganisation: null }),
}))
jest.mock('@/contexts/keyringContext', () => ({
  KeyringContext: jest
    .requireActual<typeof React>('react')
    .createContext({ keyring: { publicKey: 'me' }, setKeyring: () => {} }),
}))
// The dialog renders open
jest.mock('@/components/common/GenericDialog', () => {
  const ReactModule = jest.requireActual<typeof React>('react')
  return {
    __esModule: true,
    default: ReactModule.forwardRef(function GenericDialog(
      { children }: { children: React.ReactNode },
      _ref: unknown
    ) {
      return <div>{children}</div>
    }),
  }
})
jest.mock('@/components/users/RoleLabel', () => ({ RoleLabel: () => null }))
jest.mock('@/components/common/ColorPicker', () => ({
  ColorPicker: ({ setColor }: { setColor: (color: string) => void }) => (
    <button type="button" onClick={() => setColor('#000000')}>
      Change color
    </button>
  ),
}))
// One control per section that changes the role's permissions
jest.mock('@/components/access/PermissionSection', () => ({
  PermissionSection: ({
    title,
    rolePolicy,
    setRolePolicy,
  }: {
    title: string
    rolePolicy: { agent_permissions: Record<string, string[]> }
    setRolePolicy: (policy: unknown) => void
  }) =>
    title === 'Agent permissions' ? (
      <button
        type="button"
        onClick={() =>
          setRolePolicy({
            ...rolePolicy,
            agent_permissions: { ...rolePolicy.agent_permissions, AgentMemberships: ['read'] },
          })
        }
      >
        Change permissions
      </button>
    ) : null,
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const policy = (agentPermissions: Record<string, string[]>) =>
  JSON.stringify({
    permissions: { Roles: ['read', 'update'], ServiceAccounts: [] },
    app_permissions: {},
    agent_permissions: agentPermissions,
    global_access: false,
  })

const ownerRole = { id: 'role-owner', name: 'Owner', permissions: policy({}) }
const role = {
  id: 'role-reviewer',
  name: 'Reviewer',
  description: 'Reviews',
  color: '#ffffff',
  isDefault: false,
  permissions: policy({}),
}

describe("editing a role's permissions", () => {
  let container: HTMLDivElement
  let root: Root
  const order: string[] = []

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    order.length = 0
    mockUpdateRole.mockReset()
    mockUpdateRole.mockImplementation(async () => {
      order.push('role')
      return { data: { updateCustomRole: { role: { id: role.id } } } }
    })
    mockUpdateAgentHandlers.mockReset()
    mockUpdateAgentHandlers.mockImplementation(async () => {
      order.push('agent keys')
      return { skipped: [] }
    })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const render = async () => {
    await act(async () => {
      root.render(
        <organisationContext.Provider
          value={{ activeOrganisation: { id: 'org-1', role: ownerRole } } as never}
        >
          <ManageRoleDialog role={role as never} ownerRole={ownerRole as never} />
        </organisationContext.Provider>
      )
    })
  }

  const click = async (text: string) => {
    const element = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === text
    )
    expect(element).toBeTruthy()
    await act(async () => element!.click())
  }

  const save = async () => {
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
      for (let turn = 0; turn < 20; turn += 1)
        await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  test('the Agent keys are shared again once the new permissions are saved', async () => {
    await render()
    await click('Change permissions')

    await save()

    expect(mockUpdateAgentHandlers).toHaveBeenCalledTimes(1)
    expect(mockUpdateAgentHandlers).toHaveBeenCalledWith('org-1')
    expect(order).toEqual(['role', 'agent keys'])
    expect(toast.success).toHaveBeenCalledWith('Updated role!')
    expect(toast.warning).not.toHaveBeenCalled()
    // No service account permission changed
    expect(updateServiceAccountHandlers).not.toHaveBeenCalled()
  })

  test('a change that leaves the permissions as they were shares no Agent key', async () => {
    await render()
    await click('Change color')

    await save()

    expect(mockUpdateRole).toHaveBeenCalledTimes(1)
    expect(mockUpdateAgentHandlers).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith('Updated role!')
  })

  test.each([
    ['are refused', () => mockUpdateAgentHandlers.mockRejectedValue(new Error('No'))],
    [
      'include a copy that does not open',
      () => mockUpdateAgentHandlers.mockResolvedValue({ skipped: ['agent-1'] }),
    ],
  ])('when the Agent keys %s, the member is told the role was still updated', async (_, fail) => {
    fail()
    await render()
    await click('Change permissions')

    await save()

    expect(mockUpdateRole).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.warning).toHaveBeenCalledWith(
      'The role was updated, but the Agent keys could not be shared. Open the Agents page to retry.'
    )
  })

  test('no Agent key is shared when the role is not saved', async () => {
    mockUpdateRole.mockRejectedValue(new Error('Not allowed'))
    await render()
    await click('Change permissions')

    await save()

    expect(mockUpdateAgentHandlers).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('Something went wrong')
  })
})
