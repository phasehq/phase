import React, { act, Suspense } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import WebAuthV2 from '@/app/webauth/v2/[[...parts]]/page'

jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest.requireActual<typeof React>('react').createContext({
    activeOrganisation: null,
    organisations: null,
    setActiveOrganisation: () => {},
    loading: false,
  }),
}))
// The real top bar, with the user menu standing in for itself
jest.mock('@/components/UserMenu', () => ({
  __esModule: true,
  default: () => <div data-testid="user-menu" />,
}))
// The only part of the page that talks to the backend
const mockRequest = jest.fn()
jest.mock('@/components/webauth/WebAuthRequest', () => ({
  WebAuthRequest: (props: any) => {
    mockRequest(props)
    return <div data-testid="request" />
  },
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const SESSION_ID = 'Zk3vN0qXh2s8Jc4LwP1tQg'
const KEY = '9b2e4c61f0a87d35e2c94b1076af3d58c41e7b920d6fa3158e04c7b2916d5fa0'

describe('/webauth/v2', () => {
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

  const open = async (parts: string[] | undefined) => {
    await act(async () => {
      root.render(
        <Suspense fallback={<div>Loading</div>}>
          <WebAuthV2 params={Promise.resolve({ parts })} />
        </Suspense>
      )
      await Promise.resolve()
    })
  }

  test('the top bar has the user menu', async () => {
    await open([SESSION_ID, KEY])
    expect(container.querySelector('[data-testid="navbar"] [data-testid="user-menu"]')).toBeTruthy()
  })

  test('a request id and a link key open the request', async () => {
    await open([SESSION_ID, KEY])
    expect(container.querySelector('[data-testid="request"]')).toBeTruthy()
    expect(mockRequest).toHaveBeenCalledWith({ link: { sessionId: SESSION_ID, linkKey: KEY } })
    expect(container.textContent).not.toContain('This link is not valid')
  })

  test.each([
    ['nothing after /webauth/v2', undefined],
    ['the request id alone', [SESSION_ID]],
    ['a key that was cut short', [SESSION_ID, KEY.slice(0, 40)]],
    ['a request id that was cut short', [SESSION_ID.slice(0, 10), KEY]],
    ['a key in upper case', [SESSION_ID, KEY.toUpperCase()]],
    ['something after the key', [SESSION_ID, KEY, 'more']],
    ['one segment, as an older CLI sends', ['ODAwMi1hYmMtbmFtZQ==']],
  ])('%s is not a link, and the backend is never asked', async (_name, parts) => {
    await open(parts)
    expect(container.textContent).toContain('This link is not valid')
    expect(container.querySelector('[data-testid="request"]')).toBeNull()
    expect(mockRequest).not.toHaveBeenCalled()
  })
})
