import React, { act, Suspense } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import AgentsLayout from '@/app/[team]/agents/layout'
import { organisationContext } from '@/contexts/organisationContext'
import { useShareMissingAgentKeys } from '@/hooks/useAgentKeys'

jest.mock('next/navigation', () => ({ usePathname: () => '/acme/agents' }))
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}))
jest.mock('@/components/common/StageBadge', () => ({ StageBadge: () => null }))
jest.mock('@/hooks/useAgentKeys', () => ({ useShareMissingAgentKeys: jest.fn() }))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof React>('react')
    .createContext({ activeOrganisation: null }),
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('the Agents pages', () => {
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

  test('give members who lack a copy of an Agent key one, for the organisation shown', async () => {
    const organisation = {
      id: 'org-1',
      role: { permissions: JSON.stringify({ permissions: {}, agent_permissions: {} }) },
    }

    await act(async () => {
      root.render(
        <organisationContext.Provider value={{ activeOrganisation: organisation } as never}>
          <Suspense fallback={null}>
            <AgentsLayout params={Promise.resolve({ team: 'acme' })}>
              <p>Overview</p>
            </AgentsLayout>
          </Suspense>
        </organisationContext.Provider>
      )
    })

    expect(container.textContent).toContain('Overview')
    expect(useShareMissingAgentKeys).toHaveBeenCalled()
    expect(
      (useShareMissingAgentKeys as jest.Mock).mock.calls.every(([shown]) => shown === organisation)
    ).toBe(true)
  })
})
