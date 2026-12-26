import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { WebAuthDone, WebAuthEndState } from '@/components/webauth/WebAuthEndState'
import { organisationContext } from '@/contexts/organisationContext'

jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest.requireActual<typeof React>('react').createContext({
    activeOrganisation: null,
    organisations: null,
    setActiveOrganisation: () => {},
    loading: false,
  }),
}))
jest.mock('@/contexts/userContext', () => ({
  useUser: () => ({ user: { authMethod: 'password', authSsoOrgId: null } }),
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const org = (id: string, name: string, extra: Record<string, unknown> = {}): any => ({
  id,
  name,
  keyring: 'wrapped',
  role: { name: 'Developer' },
  requireSso: false,
  memberScimManaged: false,
  deletedAt: null,
  ...extra,
})
const acme = org('org-1', 'acme')
const globex = org('org-2', 'globex', { role: { name: 'Owner' } })

const approved = {
  result: 'approved' as const,
  kind: 'personal' as const,
  signedInAs: 'ada@example.com',
  workflow: null,
  tokenName: 'ada@laptop',
  expiry: 'Expires on 10 Dec 2026, 12:00',
  pinnedTo: null,
}

describe('the end screens of a CLI login', () => {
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
  })

  const show = async (
    screen: React.ReactNode,
    { active = null, organisations = [acme, globex] }: { active?: any; organisations?: any[] } = {}
  ) => {
    await act(async () => {
      root.render(
        <organisationContext.Provider
          value={{
            activeOrganisation: active,
            organisations,
            setActiveOrganisation: () => {},
            loading: false,
          }}
        >
          {screen}
        </organisationContext.Provider>
      )
    })
  }

  const wayOut = () => container.querySelector('a')
  const heading = () => container.querySelector('h1')?.textContent

  test.each(['invalid', 'expired', 'denied', 'complete', 'failed'] as const)(
    'the %s screen leads to an organisation',
    async (state) => {
      await show(<WebAuthEndState state={state} />)
      // None is chosen yet, so the one the approval page would open on: here the one they own
      expect(wayOut()?.getAttribute('href')).toBe('/globex')
      expect(wayOut()?.textContent).toBe('Go to globex')
    }
  )

  test('the organisation the user last made a token in comes first', async () => {
    await show(<WebAuthEndState state="expired" lastOrganisationId="org-1" />)
    expect(wayOut()?.getAttribute('href')).toBe('/acme')
  })

  test('after an answer, leads to the organisation it was given in', async () => {
    await show(<WebAuthDone outcome={approved} />, { active: acme })
    expect(heading()).toBe('Login approved')
    expect(wayOut()?.getAttribute('href')).toBe('/acme')

    await show(<WebAuthDone outcome={{ result: 'denied' }} />, { active: acme })
    expect(heading()).toBe('Login denied')
    expect(wayOut()?.getAttribute('href')).toBe('/acme')
  })

  test('an organisation this session cannot sign in to is passed over', async () => {
    await show(<WebAuthDone outcome={{ result: 'denied' }} />, {
      active: org('org-3', 'initech', { requireSso: true }),
    })
    expect(wayOut()?.getAttribute('href')).toBe('/globex')
  })

  test('with no organisation to go to, leads to the Console home page', async () => {
    await show(<WebAuthEndState state="invalid" />, { organisations: [] })
    expect(wayOut()?.getAttribute('href')).toBe('/')
    expect(wayOut()?.textContent).toBe('Go to Console')
  })

  test('a request that could not be loaded offers another try beside the way out', async () => {
    const retry = jest.fn()
    await show(<WebAuthEndState state="failed" retry={retry} />)
    const tryAgain = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Try again'
    )!
    await act(async () => tryAgain.click())
    expect(retry).toHaveBeenCalledTimes(1)
    expect(wayOut()).toBeTruthy()
  })

  test('no other end screen offers another try', async () => {
    await show(<WebAuthEndState state="expired" />)
    expect(container.textContent).not.toContain('Try again')
  })
})
