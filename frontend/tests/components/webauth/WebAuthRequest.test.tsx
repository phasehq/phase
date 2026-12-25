import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useQuery } from '@apollo/client'
import { handleSignout } from '@/apollo/client'
import { WebAuthRequest } from '@/components/webauth/WebAuthRequest'
import { organisationContext } from '@/contexts/organisationContext'
import { VECTOR_LINK_KEY, newLoginKeyPair, vectorKeyPair } from '../../helpers/webAuthXWing'

jest.mock('@/graphql/queries/webauth/getWebAuthSession.gql', () => ({
  GetWebAuthSession: 'GetWebAuthSession',
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useQuery: jest.fn(),
}))
jest.mock('@/apollo/client', () => ({ handleSignout: jest.fn() }))
const mockRouter = { push: jest.fn() }
jest.mock('next/navigation', () => ({ useRouter: () => mockRouter }))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest.requireActual<typeof React>('react').createContext({
    activeOrganisation: null,
    organisations: null,
    setActiveOrganisation: () => {},
    loading: false,
  }),
}))
// The form has its own tests. Here it stands in as the thing a pending request shows.
const mockApproval: { props: any } = { props: null }
jest.mock('@/components/webauth/WebAuthApproval', () => ({
  WebAuthApproval: (props: any) => {
    mockApproval.props = props
    return <div data-testid="approval">{props.session.id}</div>
  },
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const SESSION_ID = 'Zk3vN0qXh2s8Jc4LwP1tQg'
// The link carries the hash of the request's key. The key itself comes with the request.
const KEY = VECTOR_LINK_KEY
const link = { sessionId: SESSION_ID, linkKey: KEY }
let sessionKey = ''
const LOGIN = `/login?callbackUrl=${encodeURIComponent(`/webauth/v2/${SESSION_ID}/${KEY}`)}`

const organisation: any = { id: 'org-1', name: 'acme', memberId: 'member-1', keyring: 'wrapped' }
const session = (extra: Record<string, unknown> = {}) => ({
  id: SESSION_ID,
  publicKey: sessionKey,
  status: 'pending',
  expiresAt: new Date(Date.now() + 600000).toISOString(),
  ...extra,
})
const signedOut = { graphQLErrors: [], networkError: { statusCode: 403, message: '403' } }

describe('a CLI login link', () => {
  let container: HTMLDivElement
  let root: Root
  let refetch: jest.Mock

  beforeAll(async () => {
    sessionKey = (await vectorKeyPair()).publicKey
  })

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    refetch = jest.fn().mockResolvedValue({ data: { webAuthSession: session() } })
    mockApproval.props = null
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
    jest.useRealTimers()
  })

  const answer = (result: { data?: any; previousData?: any; error?: any }) =>
    (useQuery as jest.Mock).mockReturnValue({ loading: false, refetch, ...result })

  const mount = async (organisations: any[] | null = [organisation]) => {
    await act(async () => {
      root.render(
        <organisationContext.Provider
          value={{
            activeOrganisation: null,
            organisations,
            setActiveOrganisation: () => {},
            loading: false,
          }}
        >
          <WebAuthRequest link={link} />
        </organisationContext.Provider>
      )
      // The page checks the request's key against the link before it shows the form
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
    })
  }

  const text = () => container.textContent ?? ''
  const approval = () => container.querySelector('[data-testid="approval"]')
  const spinner = () => container.querySelector('[role="status"]')
  const button = (label: string) =>
    Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === label
    ) as HTMLButtonElement

  test('loads the request by its id and link key, from the network', async () => {
    answer({ data: { webAuthSession: session() } })
    await mount()
    expect(useQuery).toHaveBeenCalledWith(
      'GetWebAuthSession',
      expect.objectContaining({
        variables: { sessionId: SESSION_ID, linkKey: KEY },
        fetchPolicy: 'network-only',
      })
    )
  })

  describe("the request's key", () => {
    test('the form is given the key the link stands for', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      expect(approval()).toBeTruthy()
      expect(mockApproval.props.session.publicKey).toBe(sessionKey)
    })

    test('a request whose key is not the one in the link is not shown', async () => {
      const swapped = await newLoginKeyPair()
      answer({ data: { webAuthSession: session({ publicKey: swapped.publicKey }) } })
      await mount()
      expect(text()).toContain('This link is not valid')
      expect(approval()).toBeNull()
    })

    test.each([
      ['no key', null],
      ['an empty key', ''],
      ['the link key in place of the key', KEY],
      ['a key cut short', 'ab'.repeat(1215)],
    ])('a request with %s is not shown', async (_name, publicKey) => {
      answer({ data: { webAuthSession: session({ publicKey }) } })
      await mount()
      expect(text()).toContain('This link is not valid')
      expect(approval()).toBeNull()
    })

    test('a link key the backend refuses is not a valid link', async () => {
      answer({
        error: {
          graphQLErrors: [
            { message: 'This link is not valid.', extensions: { code: 'WEBAUTH_LINK_INVALID' } },
          ],
        },
      })
      await mount()
      expect(text()).toContain('This link is not valid')
      expect(text()).not.toContain('could not be loaded')
      expect(approval()).toBeNull()
      expect(handleSignout).not.toHaveBeenCalled()
    })
  })

  test('a pending request shows the approval form', async () => {
    answer({ data: { webAuthSession: session() } })
    await mount()
    expect(approval()!.textContent).toBe(SESSION_ID)
    expect(mockApproval.props.link).toEqual(link)
    expect(mockApproval.props.organisations).toEqual([organisation])
    // Nothing known about a last organisation is passed on as null
    expect(mockApproval.props.lastOrganisationId).toBeNull()
  })

  test('the organisation the backend names as last used is passed to the form', async () => {
    answer({ data: { webAuthSession: session(), webAuthLastOrganisationId: 'org-9' } })
    await mount()
    expect(mockApproval.props.lastOrganisationId).toBe('org-9')
  })

  test('waits while the request loads', async () => {
    answer({})
    await mount()
    expect(spinner()).toBeTruthy()
    expect(approval()).toBeNull()
  })

  test('waits while the organisations load', async () => {
    answer({ data: { webAuthSession: session() } })
    await mount(null)
    expect(spinner()).toBeTruthy()
    expect(approval()).toBeNull()
  })

  describe('end states', () => {
    test('a request the backend does not know has expired', async () => {
      answer({ data: { webAuthSession: null } })
      await mount()
      expect(text()).toContain('This login request has expired')
      expect(text()).toContain('Run phase auth again.')
      expect(approval()).toBeNull()
    })

    test('a denied request says so, with no form', async () => {
      answer({ data: { webAuthSession: session({ status: 'denied' }) } })
      await mount()
      expect(text()).toContain('This login request was denied')
      expect(approval()).toBeNull()
    })

    test('a request already approved says so, with no form', async () => {
      answer({ data: { webAuthSession: session({ status: 'complete' }) } })
      await mount()
      expect(text()).toContain('This login request was approved')
      expect(approval()).toBeNull()
    })

    test('each leads to the organisation the user last made a token in', async () => {
      const other = { ...organisation, id: 'org-2', name: 'globex', memberId: 'member-2' }
      answer({
        data: { webAuthSession: session({ status: 'denied' }), webAuthLastOrganisationId: 'org-2' },
      })
      await mount([organisation, other])
      const wayOut = container.querySelector('a')
      expect(wayOut?.getAttribute('href')).toBe('/globex')
      expect(wayOut?.textContent).toBe('Go to globex')
    })

    test('none of them goes anywhere', async () => {
      answer({ data: { webAuthSession: null } })
      await mount()
      expect(mockRouter.push).not.toHaveBeenCalled()
      expect(handleSignout).not.toHaveBeenCalled()
    })
  })

  describe('arriving', () => {
    test('a user with no organisation goes to onboarding', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount([])
      expect(mockRouter.push).toHaveBeenCalledWith('/onboard')
      expect(approval()).toBeNull()
    })

    test('a session that has ended goes to sign-in and back to the link', async () => {
      answer({ error: signedOut })
      await mount(null)
      expect(handleSignout).toHaveBeenCalledWith(LOGIN)
      expect(text()).not.toContain('could not be loaded')
      expect(spinner()).toBeTruthy()
    })

    test('a request that could not be loaded offers another try', async () => {
      answer({ error: { graphQLErrors: [], networkError: { message: 'Failed to fetch' } } })
      await mount()
      expect(text()).toContain('This login request could not be loaded')
      expect(handleSignout).not.toHaveBeenCalled()
      await act(async () => button('Try again').click())
      expect(refetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('after answering', () => {
    const approved = {
      result: 'approved',
      kind: 'personal',
      signedInAs: 'nimish@example.com',
      workflow: null,
      tokenName: 'nimish@Nimishs-MacBook-Pro',
      expiry: 'Expires on 10 Dec 2026, 12:00',
      pinnedTo: "Pinned to Nimish's MacBook Pro",
    }

    test('approving shows a summary and stays on the page', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      await act(async () => mockApproval.props.onDone(approved))
      expect(text()).toContain('Login approved')
      expect(text()).toContain('The Phase CLI is signed in as nimish@example.com.')
      expect(text()).toContain(
        "nimish@Nimishs-MacBook-Pro · Expires on 10 Dec 2026, 12:00 · Pinned to Nimish's MacBook Pro"
      )
      expect(approval()).toBeNull()
      expect(mockRouter.push).not.toHaveBeenCalled()
    })

    test('a service account or an Agent is named as one', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      await act(async () =>
        mockApproval.props.onDone({
          ...approved,
          kind: 'agent',
          signedInAs: 'Deploy Agent',
          workflow: 'Releases',
          pinnedTo: null,
        })
      )
      expect(text()).toContain('The Phase CLI is signed in as the Agent Deploy Agent.')
      expect(text()).toContain('Workflow Releases')
      expect(text()).not.toContain('Pinned to')
    })

    test('the summary stays when the request is gone afterwards', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      await act(async () => mockApproval.props.onDone(approved))
      // The CLI has collected the token, and the backend has forgotten the request
      answer({ data: { webAuthSession: null } })
      await mount()
      expect(text()).toContain('Login approved')
      expect(text()).not.toContain('expired')
    })

    test('denying says so and stays on the page', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      await act(async () => mockApproval.props.onDone({ result: 'denied' }))
      expect(text()).toContain('Login denied')
      expect(text()).toContain('No token was made.')
      expect(mockRouter.push).not.toHaveBeenCalled()
    })

    test('a link with the wrong key is not valid', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      await act(async () => mockApproval.props.onEnded('invalid'))
      expect(text()).toContain('This link is not valid')
      expect(approval()).toBeNull()
    })

    test('a request the backend calls expired is, even while it still looks pending', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      await act(async () => mockApproval.props.onEnded('expired'))
      expect(text()).toContain('This login request has expired')
    })
  })

  describe('looking again', () => {
    test('says where the request stands now', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      refetch.mockResolvedValueOnce({ data: { webAuthSession: null } })
      await expect(mockApproval.props.recheck()).resolves.toBe('expired')
      refetch.mockResolvedValueOnce({ data: { webAuthSession: session({ status: 'complete' }) } })
      await expect(mockApproval.props.recheck()).resolves.toBe('complete')
      refetch.mockResolvedValueOnce({ data: { webAuthSession: session() } })
      await expect(mockApproval.props.recheck()).resolves.toBe('pending')
    })

    test('says nothing when the request could not be loaded', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      refetch.mockRejectedValueOnce(new Error('Failed to fetch'))
      await expect(mockApproval.props.recheck()).resolves.toBeNull()
      expect(handleSignout).not.toHaveBeenCalled()
    })

    test('goes to sign-in when the session has ended meanwhile', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      refetch.mockRejectedValueOnce(signedOut)
      await act(async () => {
        await expect(mockApproval.props.recheck()).resolves.toBeNull()
      })
      expect(handleSignout).toHaveBeenCalledWith(LOGIN)
    })

    test('the form passes on a session that ended while approving', async () => {
      answer({ data: { webAuthSession: session() } })
      await mount()
      await act(async () => mockApproval.props.onSignedOut())
      expect(handleSignout).toHaveBeenCalledWith(LOGIN)
      expect(approval()).toBeNull()
    })

    test('a look that fails keeps the request that was loaded', async () => {
      const loaded = { webAuthSession: session() }
      answer({ data: loaded })
      await mount()
      answer({ data: undefined, previousData: loaded, error: new Error('Failed to fetch') })
      await mount()
      expect(approval()).toBeTruthy()
      expect(text()).not.toContain('could not be loaded')
    })
  })

  describe('when the request runs out of time', () => {
    test('looks once, so a page left open says it has expired', async () => {
      jest.useFakeTimers()
      answer({
        data: { webAuthSession: session({ expiresAt: new Date(Date.now() + 5000).toISOString() }) },
      })
      await mount()
      expect(refetch).not.toHaveBeenCalled()

      await act(async () => {
        jest.advanceTimersByTime(4000)
      })
      expect(refetch).not.toHaveBeenCalled()

      await act(async () => {
        jest.advanceTimersByTime(3000)
      })
      expect(refetch).toHaveBeenCalledTimes(1)

      // The backend's clock is behind this one: the request is still pending. No second look.
      await act(async () => {
        jest.advanceTimersByTime(600000)
      })
      expect(refetch).toHaveBeenCalledTimes(1)
    })

    test('does not look after the user has answered', async () => {
      jest.useFakeTimers()
      answer({
        data: { webAuthSession: session({ expiresAt: new Date(Date.now() + 5000).toISOString() }) },
      })
      await mount()
      await act(async () => mockApproval.props.onDone({ result: 'denied' }))
      await act(async () => {
        jest.advanceTimersByTime(60000)
      })
      expect(refetch).not.toHaveBeenCalled()
    })
  })
})
