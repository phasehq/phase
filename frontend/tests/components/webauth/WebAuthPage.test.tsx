import React, { act, Suspense } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import WebAuthV2 from '@/app/webauth/v2/[[...parts]]/page'

const mockNavbar = jest.fn()
jest.mock('@/components/layout/OnboardingNavbar', () => ({
  __esModule: true,
  default: (props: any) => {
    mockNavbar(props)
    return <nav />
  },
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
    window.sessionStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const open = async (address: string, parts?: string[]) => {
    window.history.replaceState(null, '', address)
    await act(async () => {
      root.render(
        <Suspense fallback={<div>Loading</div>}>
          <WebAuthV2 params={Promise.resolve({ parts })} />
        </Suspense>
      )
      await Promise.resolve()
    })
  }
  const LINK = `/webauth/v2#${SESSION_ID}/${KEY}`

  test('the top bar has no user menu: the card says who is signed in', async () => {
    await open(LINK)
    expect(mockNavbar).toHaveBeenCalledWith({ userMenu: false })
  })

  test('a request id and a link key after the # open the request', async () => {
    await open(LINK)
    expect(container.querySelector('[data-testid="request"]')).toBeTruthy()
    expect(mockRequest).toHaveBeenCalledWith({ link: { sessionId: SESSION_ID, linkKey: KEY } })
    expect(container.textContent).not.toContain('This link is not valid')
  })

  test('coming back from sign-in to the bare page opens the same request', async () => {
    await open(LINK)
    await act(async () => root.unmount())
    root = createRoot(container)
    mockRequest.mockClear()
    await open('/webauth/v2')
    expect(mockRequest).toHaveBeenCalledWith({ link: { sessionId: SESSION_ID, linkKey: KEY } })
    expect(window.location.hash).toBe(`#${SESSION_ID}/${KEY}`)
  })

  test('another link pasted over this one opens that request', async () => {
    const other = 'aAbBcCdDeEfFgGhH_-0189'
    await open(LINK)
    await act(async () => {
      window.history.replaceState(null, '', `/webauth/v2#${other}/${KEY}`)
      window.dispatchEvent(new Event('hashchange'))
    })
    expect(mockRequest).toHaveBeenLastCalledWith({ link: { sessionId: other, linkKey: KEY } })
  })

  test.each([
    ['nothing after /webauth/v2', '/webauth/v2', undefined],
    ['the request id alone', `/webauth/v2#${SESSION_ID}`, undefined],
    ['a key that was cut short', `/webauth/v2#${SESSION_ID}/${KEY.slice(0, 40)}`, undefined],
    ['a request id that was cut short', `/webauth/v2#${SESSION_ID.slice(0, 10)}/${KEY}`, undefined],
    ['a key in upper case', `/webauth/v2#${SESSION_ID}/${KEY.toUpperCase()}`, undefined],
    ['something after the key', `/webauth/v2#${SESSION_ID}/${KEY}/more`, undefined],
    ['the link as a path', `/webauth/v2/${SESSION_ID}/${KEY}`, [SESSION_ID, KEY]],
    ['a path before a good link', `/webauth/v2/x#${SESSION_ID}/${KEY}`, ['x']],
    ['one segment, as an older CLI sends', '/webauth/v2/ODAwMi1hYmM', ['ODAwMi1hYmM']],
  ])('%s is not a link, and the backend is never asked', async (_name, address, parts) => {
    await open(address, parts)
    expect(container.textContent).toContain('This link is not valid')
    expect(container.querySelector('[data-testid="request"]')).toBeNull()
    expect(mockRequest).not.toHaveBeenCalled()
  })
})
