import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { toast } from 'react-toastify'
import { TransferOwnershipSection } from '@/components/settings/organisation/TransferOwnershipSection'
import { organisationContext } from '@/contexts/organisationContext'

const mockTransfer = jest.fn()
const mockFetchMembers = jest.fn()
const mockPush = jest.fn()
const mockUpdateAgentHandlers = jest.fn()

const globalAccess = JSON.stringify({ permissions: {}, global_access: true })
const members = [
  { id: 'member-me', fullName: 'Olivia Owner', role: { permissions: globalAccess }, self: true },
  { id: 'member-admin', fullName: 'Adam Admin', role: { permissions: globalAccess }, self: false },
]

jest.mock('@/graphql/queries/organisation/getOrganisationMembers.gql', () => ({
  __esModule: true,
  default: 'GetOrganisationMembers',
}))
jest.mock('@/graphql/mutations/organisation/transferOwnership.gql', () => ({
  __esModule: true,
  default: 'TransferOwnership',
}))
jest.mock('@apollo/client', () => ({
  useMutation: () => [mockTransfer, { loading: false }],
  useLazyQuery: () => [mockFetchMembers, { data: { organisationMembers: members } }],
}))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock('@/utils/appConfig', () => ({ isCloudHosted: () => false }))
jest.mock('@/hooks/useAgentKeys', () => ({
  useUpdateAgentHandlers: () => mockUpdateAgentHandlers,
}))
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof React>('react')
    .createContext({ activeOrganisation: null }),
}))
jest.mock('@/components/users/RoleLabel', () => ({ RoleLabel: () => null }))
jest.mock('@/components/common/Avatar', () => ({ Avatar: () => null }))
// Render the dialog open: its body shows and onOpen fires once, as when the owner opens it.
jest.mock('@/components/common/GenericDialog', () => {
  const ReactModule = jest.requireActual<typeof React>('react')
  return {
    __esModule: true,
    default: ReactModule.forwardRef(function GenericDialog(
      { children, onOpen }: { children: React.ReactNode; onOpen?: () => void },
      _ref: unknown
    ) {
      const opened = ReactModule.useRef(onOpen)
      ReactModule.useEffect(() => opened.current?.(), [])
      return <div>{children}</div>
    }),
  }
})
// Each member is a plain button: choosing one is one click
jest.mock('@headlessui/react', () => {
  const ReactModule = jest.requireActual<typeof React>('react')
  const Choose = ReactModule.createContext<(member: unknown) => void>(() => {})
  const Combobox = ({ children, onChange }: any) => (
    <Choose.Provider value={onChange}>{children({ open: true })}</Choose.Provider>
  )
  Combobox.Input = function ComboboxInput() {
    return null
  }
  Combobox.Button = function ComboboxButton({ children }: any) {
    return <>{children}</>
  }
  Combobox.Options = function ComboboxOptions({ children }: any) {
    return <>{children}</>
  }
  Combobox.Option = function ComboboxOption({ children, value }: any) {
    const choose = ReactModule.useContext(Choose)
    return (
      <button type="button" data-member={value.id} onClick={() => choose(value)}>
        {children({ active: false, selected: false })}
      </button>
    )
  }
  return { Combobox, Transition: ({ children }: any) => <>{children}</> }
})
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('transferring ownership', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    mockTransfer.mockImplementation(async ({ onCompleted }) => {
      onCompleted?.()
      return {}
    })
    mockUpdateAgentHandlers.mockResolvedValue({ skipped: [] })
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
    jest.restoreAllMocks()
  })

  const settle = async () => {
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  const click = async (element: Element | null | undefined) => {
    expect(element).toBeTruthy()
    await act(async () => {
      ;(element as HTMLElement).click()
      await settle()
    })
  }

  const button = (text: string) =>
    Array.from(container.querySelectorAll('button')).find(
      (element) => element.textContent?.trim() === text
    )

  const transferToTheAdmin = async () => {
    await act(async () => {
      root.render(
        <organisationContext.Provider
          value={
            {
              activeOrganisation: { id: 'org-1', name: 'acme', role: { name: 'Owner' } },
            } as never
          }
        >
          <TransferOwnershipSection />
        </organisationContext.Provider>
      )
    })
    await click(container.querySelector('button[data-member="member-admin"]'))
    await click(button('Next'))
    for (const checkbox of Array.from(container.querySelectorAll('[role="checkbox"]')))
      await click(checkbox)
    await click(button('Transfer Ownership'))
  }

  test('the Agent keys are shared again after the transfer, without holding it up', async () => {
    await transferToTheAdmin()

    expect(mockTransfer).toHaveBeenCalledTimes(1)
    expect(mockTransfer.mock.calls[0][0].variables).toMatchObject({
      organisationId: 'org-1',
      newOwnerId: 'member-admin',
    })
    expect(mockUpdateAgentHandlers).toHaveBeenCalledTimes(1)
    expect(mockUpdateAgentHandlers).toHaveBeenCalledWith('org-1', { quiet: true })
    expect(toast.success).toHaveBeenCalledWith('Ownership transferred successfully.')
    expect(mockPush).toHaveBeenCalledWith('/acme/access/members')
    expect(console.error).not.toHaveBeenCalled()
  })

  test('Agent keys that could not be shared are logged, and the transfer still completes', async () => {
    mockUpdateAgentHandlers.mockRejectedValue(new Error('No'))

    await transferToTheAdmin()

    expect(console.error).toHaveBeenCalledWith(
      'The Agent keys could not be shared',
      expect.any(Error)
    )
    expect(toast.success).toHaveBeenCalledWith('Ownership transferred successfully.')
    expect(mockPush).toHaveBeenCalledWith('/acme/access/members')
  })

  test('a copy that cannot be opened is logged', async () => {
    mockUpdateAgentHandlers.mockResolvedValue({ skipped: ['agent-1'] })

    await transferToTheAdmin()

    expect(console.error).toHaveBeenCalledWith(
      'Your copy of the key of these Agents cannot be used: agent-1'
    )
  })

  test('a refused transfer shares no Agent key', async () => {
    mockTransfer.mockImplementation(async ({ onError }) => {
      onError?.(new Error('Not allowed'))
      return {}
    })

    await transferToTheAdmin()

    expect(mockUpdateAgentHandlers).not.toHaveBeenCalled()
    expect(mockPush).not.toHaveBeenCalled()
  })
})
