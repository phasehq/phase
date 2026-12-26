import React, { act, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { useQuery } from '@apollo/client'

import { organisationContext } from '@/contexts/organisationContext'
import TeamLayout from '@/app/[team]/layout'

let mockPath = ''
jest.mock('@/app/globals.css', () => ({}))
jest.mock('next/navigation', () => ({
  usePathname: () => mockPath,
  useRouter: () => ({ push: jest.fn() }),
}))
jest.mock('@apollo/client', () => ({ useQuery: jest.fn() }))
jest.mock('@/graphql/queries/organisation/getOrganisationPlan.gql', () => ({
  GetOrganisationPlan: 'GetOrganisationPlan',
}))
jest.mock('@/contexts/userContext', () => ({ useUser: () => ({ user: null }) }))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest.requireActual<typeof React>('react').createContext({}),
}))
jest.mock('@/components/layout/Sidebar', () => () => null)
jest.mock('@/components/layout/PageTitle', () => ({ PageTitle: () => null }))
jest.mock('@/components/common/CommandPalette', () => () => null)
jest.mock('@/components/auth/UnlockKeyringDialog', () => () => null)
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const acme = { id: 'org-1', name: 'acme', keyring: '' }

// These pages ask for nothing of the organisation until their last step, so the layout has to
test.each([
  ['/acme/account-init', false],
  ['/acme/recovery', false],
  ['/acme/apps', true],
])('%s: the layout leaves the check to the page itself: %s', async (path, skip) => {
  mockPath = path
  const root = createRoot(document.createElement('div'))
  await act(async () => {
    root.render(
      <Suspense>
        <organisationContext.Provider
          value={
            {
              organisations: [{ ...acme, keyring: path.endsWith('init') ? '' : 'k' }],
              activeOrganisation: null,
              setActiveOrganisation: jest.fn(),
              loading: false,
            } as any
          }
        >
          <TeamLayout params={Promise.resolve({ team: 'acme' })}>page</TeamLayout>
        </organisationContext.Provider>
      </Suspense>
    )
  })

  expect(useQuery).toHaveBeenLastCalledWith('GetOrganisationPlan', {
    variables: { organisationId: 'org-1' },
    skip,
  })
  await act(async () => root.unmount())
})
