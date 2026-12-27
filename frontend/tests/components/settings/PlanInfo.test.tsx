import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useQuery } from '@apollo/client'
import { PlanInfo } from '@/components/settings/organisation/PlanInfo'
import { organisationContext } from '@/contexts/organisationContext'
import { GetOrganisationPlan } from '@/graphql/queries/organisation/getOrganisationPlan.gql'
import { isCloudHosted } from '@/utils/appConfig'

jest.mock('@/graphql/queries/organisation/getOrganisationPlan.gql', () => ({
  GetOrganisationPlan: Symbol('GetOrganisationPlan'),
}))
jest.mock('@/graphql/queries/organisation/getOrganisationLicense.gql', () => ({
  GetOrgLicense: Symbol('GetOrgLicense'),
}))
jest.mock('@/utils/appConfig', () => ({
  ...jest.requireActual('@/utils/appConfig'),
  isCloudHosted: jest.fn(() => false),
}))
jest.mock('@/utils/access/permissions', () => ({
  ...jest.requireActual('@/utils/access/permissions'),
  userHasPermission: () => true,
}))
jest.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }))
jest.mock('@/components/settings/organisation/UpsellDialog', () => ({ UpsellDialog: () => null }))
jest.mock('@/ee/billing/MigratePricing', () => ({ MigratePricingDialog: () => null }))
jest.mock('@/ee/billing/StripeBillingInfo', () => ({
  StripeBillingInfo: () => <div data-testid="billing" />,
}))
jest.mock('@/ee/billing/PostCheckoutScreen', () => ({ PostCheckoutScreen: () => null }))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useQuery: jest.fn(),
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof import('react')>('react')
    .createContext({ activeOrganisation: undefined }),
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const inAYear = new Date(Date.now() + 365 * 86400 * 1000).toISOString()

describe('PlanInfo', () => {
  let container: HTMLDivElement
  let root: Root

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

  const render = async ({
    plan,
    organisationPlan,
    license = null,
    cloud = false,
  }: {
    plan: string
    organisationPlan: object
    license?: object | null
    cloud?: boolean
  }) => {
    ;(isCloudHosted as jest.Mock).mockReturnValue(cloud)
    ;(useQuery as jest.Mock).mockImplementation((document) =>
      document === GetOrganisationPlan
        ? { data: { organisationPlan }, loading: false }
        : { data: { organisationLicense: license }, loading: false }
    )
    await act(async () => {
      root.render(
        <organisationContext.Provider
          value={
            {
              activeOrganisation: { id: 'org-1', name: 'acme', plan, pricingVersion: 2, role: {} },
            } as never
          }
        >
          <PlanInfo />
        </organisationContext.Provider>
      )
    })
  }

  const meters = () => container.querySelectorAll('[role="img"]').length

  test("a license's seats are counted against the limit the backend reports", async () => {
    await render({
      plan: 'PR',
      license: {
        id: 'lic_1',
        customerName: 'Acme',
        plan: 'PR',
        seats: 10,
        expiresAt: inAYear,
      },
      organisationPlan: {
        seatLimit: 10,
        maxEnvsPerApp: 10,
        maxWorkflowsPerAgent: 10,
        appCount: 2,
        agentCount: 3,
        seatsUsed: { users: 5, serviceAccounts: 4, agents: 3, total: 8 },
      },
    })

    expect(container.textContent).toContain('8 of 10 seats used')
    expect(container.textContent).toContain('Members5Agents3Free2')
    expect(container.textContent).toContain('10 seats · Expires')
    // The license lifts the environment cap; the Workflow cap still applies
    expect(container.textContent).toContain('Up to 10 Workflows per Agent')
    expect(container.textContent).not.toContain('environments per app')
  })

  test('paid Cloud shows the seats in use, split by kind, without a limit', async () => {
    await render({
      plan: 'EN',
      cloud: true,
      organisationPlan: {
        seatLimit: null,
        appCount: 3,
        agentCount: 4,
        seatsUsed: { users: 12, serviceAccounts: 2, agents: 4, total: 16 },
      },
    })

    expect(container.textContent).toContain('16 seats in use')
    expect(container.textContent).not.toContain('billed')
    expect(container.textContent).not.toContain('Free')
    expect(meters()).toBe(1)
    expect(container.querySelector('[data-testid="billing"]')).not.toBeNull()
  })

  test('self-hosted Free has no seat limit, and its own Agent limit', async () => {
    await render({
      plan: 'FR',
      organisationPlan: {
        seatLimit: null,
        maxAgents: 3,
        maxEnvsPerApp: 3,
        maxWorkflowsPerAgent: 3,
        appCount: 0,
        agentCount: 2,
        seatsUsed: { users: 1, serviceAccounts: 0, agents: 0, total: 1 },
      },
    })

    expect(container.textContent).toContain('1 seat used, no seat limit')
    expect(container.textContent).toContain('2 of 3 Agents')
    expect(container.textContent).toContain(
      'Up to 3 environments per app and 3 Workflows per Agent'
    )
    // Only the Agents quota has a bar
    expect(meters()).toBe(1)
  })
})
