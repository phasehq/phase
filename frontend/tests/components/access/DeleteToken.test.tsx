import React, { act, Suspense } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ApolloClient, ApolloLink, ApolloProvider, InMemoryCache, Observable } from '@apollo/client'
import { toast } from 'react-toastify'

import UserTokens from '@/app/[team]/access/authentication/page'
import MemberDetail from '@/app/[team]/access/members/[memberId]/page'
import { ServiceAccountTokens } from '@/app/[team]/access/service-accounts/[account]/_components/ServiceAccountTokens'
import type { ServiceAccountType } from '@/apollo/graphql'

// The documents the pages really send: what a list shows depends on which query is read again
function mockGql(file: string) {
  const document = jest
    .requireActual('@apollo/client')
    .gql(jest.requireActual('fs').readFileSync(`${process.cwd()}/graphql/${file}`, 'utf8'))
  return { __esModule: true, default: document, [document.definitions[0].name.value]: document }
}
jest.mock('@/graphql/queries/users/getOrganisationMemberDetail.gql', () =>
  mockGql('queries/users/getOrganisationMemberDetail.gql')
)
jest.mock('@/graphql/queries/users/getUserTokens.gql', () =>
  mockGql('queries/users/getUserTokens.gql')
)
jest.mock('@/graphql/mutations/users/deleteUserToken.gql', () =>
  mockGql('mutations/users/deleteUserToken.gql')
)
jest.mock('@/graphql/queries/service-accounts/getServiceAccountTokens.gql', () =>
  mockGql('queries/service-accounts/getServiceAccountTokens.gql')
)
jest.mock('@/graphql/mutations/service-accounts/deleteServiceAccountToken.gql', () =>
  mockGql('mutations/service-accounts/deleteServiceAccountToken.gql')
)
jest.mock('@/graphql/queries/teams/getTeams.gql', () => ({
  GetTeams: jest.requireActual('@apollo/client').gql`
    query GetTeams {
      teams {
        id
      }
    }
  `,
}))
// The rest of the pages
jest.mock('@/app/[team]/access/members/_components/RoleSelector', () => ({
  RoleSelector: () => null,
}))
jest.mock('@/app/[team]/access/members/_components/DeleteMemberConfirmDialog', () => ({
  DeleteMemberConfirmDialog: () => null,
}))
jest.mock('@/app/[team]/access/members/_components/AddAppToMemberButton', () => ({
  AddAppToMemberButton: () => null,
}))
jest.mock('@/components/access/UpdateAccountNetworkPolicies', () => ({
  UpdateAccountNetworkPolicies: () => null,
}))
jest.mock('@/components/apps/tokens/CreateUserTokenDialog', () => ({
  CreateUserTokenDialog: () => null,
}))
jest.mock(
  '@/app/[team]/access/service-accounts/[account]/_components/CreateServiceAccountTokenDialog',
  () => ({ __esModule: true, default: () => null })
)
jest.mock('@/components/apps/EncryptionModeIndicator', () => ({ SseLabel: () => null }))
jest.mock('@/components/common/Avatar', () => ({ Avatar: () => null }))
jest.mock('@/utils/access/permissions', () => ({
  userHasPermission: () => true,
  describeAccessBeyondCaller: () => '',
}))
jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props} />,
}))
jest.mock('react-toastify', () => ({ toast: { error: jest.fn(), success: jest.fn() } }))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof React>('react')
    .createContext({ activeOrganisation: { id: 'org-1', role: { permissions: '{}' } } }),
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
// jsdom has no Web Animations; the dialog's transition asks for them.
Element.prototype.getAnimations = () => []

const memberPage = <MemberDetail params={Promise.resolve({ team: 'acme', memberId: 'member-1' })} />

const serviceAccount = (
  <ServiceAccountTokens
    account={{ id: 'account-1' } as ServiceAccountType}
    effectivePermissions={null}
  />
)

/** The mutations that delete a token, and what each calls its id */
const DELETES: Record<string, string> = {
  RevokeUserToken: 'tokenId',
  DeleteServiceAccountTokenOp: 'id',
}

describe('deleting tokens', () => {
  let container: HTMLDivElement
  let root: Root
  /** What the server has */
  let tokens: string[]
  let offline: boolean
  /** The tokens it was asked to delete, and whether the page shows the error itself */
  let asked: { name: string; quiet: boolean }[]

  const row = (name: string) => ({
    __typename: 'UserTokenType',
    id: `id-${name}`,
    name,
    wrappedKeyShare: '',
    createdAt: '2026-01-01T00:00:00Z',
    expiresAt: null,
    device: null,
  })
  const member = () => ({
    __typename: 'OrganisationMemberType',
    id: 'member-1',
    role: {
      __typename: 'RoleType',
      id: 'admin',
      name: 'Admin',
      description: '',
      permissions: '{}',
      color: '',
    },
    identityKey: 'key',
    email: 'admin@example.com',
    fullName: 'An Admin',
    avatarUrl: null,
    createdAt: '2026-01-01T00:00:00Z',
    lastLogin: null,
    self: false,
    scimManaged: false,
    appMemberships: [],
    tokens: tokens.map(row),
    networkPolicies: [],
  })

  const account = () => ({
    __typename: 'ServiceAccountType',
    id: 'account-1',
    tokens: tokens.map((name) => ({
      ...row(name),
      __typename: 'ServiceAccountTokenType',
      createdBy: null,
      createdByServiceAccount: null,
      lastUsed: null,
    })),
  })

  /** Deletes a token once, as the API does */
  const deleteToken = (field: string, tokenId: string) => {
    if (!tokens.some((name) => row(name).id === tokenId))
      return { data: { [field]: null }, errors: [{ message: 'Token not found' }] }
    tokens = tokens.filter((name) => row(name).id !== tokenId)
    return { data: { [field]: { __typename: 'Deleted', ok: true } } }
  }
  const server = new ApolloLink(
    ({ operationName, variables, getContext }) =>
      new Observable((observer) => {
        const tokenId = variables[DELETES[operationName]]
        if (tokenId)
          asked.push({
            name: tokenId.replace('id-', ''),
            quiet: !!getContext().suppressGlobalErrorToast,
          })
        if (offline) return observer.error(new Error('Failed to fetch'))
        const answers: Record<string, () => object> = {
          GetOrganisationMemberDetail: () => ({ data: { organisationMembers: [member()] } }),
          GetUserTokens: () => ({ data: { userTokens: tokens.map(row) } }),
          GetTeams: () => ({ data: { teams: [] } }),
          GetServiceAccountTokens: () => ({ data: { serviceAccounts: [account()] } }),
          RevokeUserToken: () => deleteToken('deleteUserToken', tokenId),
          DeleteServiceAccountTokenOp: () => deleteToken('deleteServiceAccountToken', tokenId),
        }
        observer.next(answers[operationName]() as object)
        observer.complete()
      })
  )

  const settle = () =>
    act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))))
  const open = async (page: React.ReactElement) => {
    const client = new ApolloClient({ link: server, cache: new InMemoryCache() })
    await act(async () =>
      root.render(
        <ApolloProvider client={client}>
          <Suspense>{page}</Suspense>
        </ApolloProvider>
      )
    )
    await settle()
  }

  const listed = () =>
    ['first', 'second', 'third'].filter((name) =>
      Array.from(container.querySelectorAll('.group')).some((element) =>
        element.textContent!.includes(name)
      )
    )
  const errors = () => (toast.error as jest.Mock).mock.calls.map(([message]) => message)
  const dialog = () => document.querySelector('[role="dialog"]')
  const click = async (within: Element, label: RegExp) => {
    const button = Array.from(within.querySelectorAll('button')).find((candidate) =>
      label.test(candidate.textContent!.trim())
    )!
    await act(async () => button.click())
    await settle()
  }
  /** The row's Delete, and then the one in the dialog that asks to confirm */
  const deleteFromRow = async (name: string) => {
    const line = Array.from(container.querySelectorAll('.group')).find((element) =>
      element.textContent!.includes(name)
    )!
    await click(line, /^Delete$/)
    await click(dialog()!, /^Delete( Token)?$/)
  }

  beforeEach(() => {
    tokens = ['first', 'second', 'third']
    offline = false
    asked = []
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    // The dialog logs its error, and Apollo that a list it reads again has got shorter
    jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
    jest.restoreAllMocks()
  })

  describe.each([
    ["on a member's page", memberPage],
    ['on your own', <UserTokens key="own" />],
    ["on a service account's", serviceAccount],
  ])('%s', (_, page) => {
    it('takes each one off the list, so that the next can be deleted', async () => {
      await open(page)
      expect(listed()).toEqual(['first', 'second', 'third'])

      await deleteFromRow('first')
      expect(listed()).toEqual(['second', 'third'])
      expect(dialog()).toBeNull()

      await deleteFromRow('second')
      expect(listed()).toEqual(['third'])
      expect(asked.map(({ name }) => name)).toEqual(['first', 'second'])
      expect(errors()).toEqual([])
    })

    it('says that one is already gone, and takes it off the list', async () => {
      await open(page)
      tokens = ['second', 'third']

      await deleteFromRow('first')

      expect(errors()).toEqual(['Failed to delete token: Token not found'])
      expect(toast.success).not.toHaveBeenCalled()
      expect(listed()).toEqual(['second', 'third'])
      expect(dialog()).toBeNull()
      // Said once: not also by the link that shows the errors of every request
      expect(asked).toEqual([{ name: 'first', quiet: true }])
    })

    it('keeps the list when the server is out of reach', async () => {
      await open(page)
      offline = true

      await deleteFromRow('first')
      expect(errors()).toEqual(['Failed to delete token: Failed to fetch'])
      expect(toast.success).not.toHaveBeenCalled()
      expect(listed()).toEqual(['first', 'second', 'third'])

      offline = false
      await deleteFromRow('first')
      expect(listed()).toEqual(['second', 'third'])
    })
  })

  it("leaves the rest of a member's page as it was", async () => {
    await open(memberPage)
    // A page that showed its spinner in between would have drawn a new one
    const heading = container.querySelector('h3')!
    expect(heading.textContent).toBe('An Admin')

    await deleteFromRow('first')

    expect(heading.isConnected).toBe(true)
  })
})
