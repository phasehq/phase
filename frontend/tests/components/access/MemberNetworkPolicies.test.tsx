import React, { act, Suspense } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ApolloClient, ApolloLink, ApolloProvider, InMemoryCache, Observable } from '@apollo/client'

import MemberDetail from '@/app/[team]/access/members/[memberId]/page'

// The documents the page and its dialog really send: only some queries hold a member's policies
function mockGql(file: string) {
  const document = jest
    .requireActual('@apollo/client')
    .gql(jest.requireActual('fs').readFileSync(`${process.cwd()}/graphql/${file}`, 'utf8'))
  return { __esModule: true, default: document, [document.definitions[0].name.value]: document }
}
jest.mock('@/graphql/queries/users/getOrganisationMemberDetail.gql', () =>
  mockGql('queries/users/getOrganisationMemberDetail.gql')
)
jest.mock('@/graphql/queries/access/getNetworkPolicies.gql', () =>
  mockGql('queries/access/getNetworkPolicies.gql')
)
jest.mock('@/graphql/queries/service-accounts/getServiceAccountDetail.gql', () =>
  mockGql('queries/service-accounts/getServiceAccountDetail.gql')
)
jest.mock('@/graphql/mutations/access/updateAccountNetworkPolicies.gql', () =>
  mockGql('mutations/access/updateAccountNetworkPolicies.gql')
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
// The rest of the page
jest.mock('@/app/[team]/access/members/_components/RoleSelector', () => ({
  RoleSelector: () => null,
}))
jest.mock('@/app/[team]/access/members/_components/DeleteMemberConfirmDialog', () => ({
  DeleteMemberConfirmDialog: () => null,
}))
jest.mock('@/app/[team]/access/members/_components/AddAppToMemberButton', () => ({
  AddAppToMemberButton: () => null,
}))
jest.mock('@/app/[team]/access/members/_components/DeleteUserTokenDialog', () => ({
  DeleteUserTokenDialog: () => null,
}))
jest.mock('@/app/[team]/access/network/_components/CreateNetworkPolicyDialog', () => ({
  CreateNetworkAccessPolicyDialog: () => null,
}))
jest.mock('@/components/settings/organisation/PlanLabel', () => ({ PlanLabel: () => null }))
jest.mock('@/components/settings/organisation/UpsellDialog', () => ({ UpsellDialog: () => null }))
jest.mock('@/components/apps/EncryptionModeIndicator', () => ({ SseLabel: () => null }))
jest.mock('@/components/common/Avatar', () => ({ Avatar: () => null }))
jest.mock('@/utils/access/permissions', () => ({ userHasPermission: () => true }))
jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props} />,
}))
jest.mock('react-toastify', () => ({ toast: { error: jest.fn(), success: jest.fn() } }))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest.requireActual<typeof React>('react').createContext({
    activeOrganisation: { id: 'org-1', plan: 'EN', role: { permissions: '{}' } },
  }),
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
// jsdom has no Web Animations; the dialog's transition asks for them.
Element.prototype.getAnimations = () => []

const OFFICE = {
  __typename: 'NetworkAccessPolicyType',
  id: 'policy-1',
  name: 'Office',
  allowedIps: '203.0.113.0/24',
  isGlobal: false,
}

describe("a member's network policies", () => {
  let container: HTMLDivElement
  let root: Root
  /** What the server has for the member */
  let policies: (typeof OFFICE)[]

  const member = () => ({
    __typename: 'OrganisationMemberType',
    id: 'member-1',
    role: {
      __typename: 'RoleType',
      id: 'developer',
      name: 'Developer',
      description: '',
      permissions: '{}',
      color: '',
    },
    identityKey: 'key',
    email: 'developer@example.com',
    fullName: 'A Developer',
    avatarUrl: null,
    createdAt: '2026-01-01T00:00:00Z',
    lastLogin: null,
    self: false,
    scimManaged: false,
    appMemberships: [],
    tokens: [],
    networkPolicies: policies,
  })
  const server = new ApolloLink(
    ({ operationName, variables }) =>
      new Observable((observer) => {
        const answers: Record<string, () => object> = {
          GetOrganisationMemberDetail: () => ({ organisationMembers: [member()] }),
          GetTeams: () => ({ teams: [] }),
          GetNetworkPolicies: () => ({
            networkAccessPolicies: [
              { ...OFFICE, createdAt: null, createdBy: null, updatedAt: null, updatedBy: null },
            ],
            clientIp: '203.0.113.9',
          }),
          UpdateAccountNetworkPolicy: () => {
            policies = variables.accounts[0].policyIds.length ? [OFFICE] : []
            return { updateAccountNetworkAccessPolicies: { __typename: 'Updated', ok: true } }
          },
        }
        observer.next({ data: answers[operationName]() as Record<string, unknown> })
        observer.complete()
      })
  )

  const settle = () =>
    act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))))
  const click = async (element: HTMLElement) => {
    await act(async () => element.click())
    await settle()
  }
  const dialog = () => document.querySelector('[role="dialog"]')!
  const button = (within: Element, label: RegExp) =>
    Array.from(within.querySelectorAll('button')).find((candidate) =>
      label.test(candidate.textContent!.trim())
    )!
  /** Opens the dialog, turns the policy on or off, and saves */
  const toggleOffice = async () => {
    await click(button(container, /policy|policies/i))
    await click(dialog().querySelector<HTMLElement>('[role="switch"]')!)
    await click(button(dialog(), /^Save$/))
  }

  beforeEach(() => {
    policies = []
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.restoreAllMocks()
  })

  it('are shown on their page as soon as they are changed', async () => {
    const client = new ApolloClient({ link: server, cache: new InMemoryCache() })
    await act(async () =>
      root.render(
        <ApolloProvider client={client}>
          <Suspense>
            <MemberDetail params={Promise.resolve({ team: 'acme', memberId: 'member-1' })} />
          </Suspense>
        </ApolloProvider>
      )
    )
    await settle()
    expect(container.textContent).not.toContain('Office')

    await toggleOffice()
    expect(policies).toEqual([OFFICE])
    expect(container.textContent).toContain('Office')

    await toggleOffice()
    expect(policies).toEqual([])
    expect(container.textContent).not.toContain('Office')
  })
})
