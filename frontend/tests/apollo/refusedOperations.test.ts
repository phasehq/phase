export {}

jest.mock('cross-fetch', () => ({
  ...jest.requireActual('cross-fetch'),
  __esModule: true,
  default: jest.fn(),
}))
jest.mock('axios', () => ({ __esModule: true, default: {} }))
jest.mock('posthog-js', () => ({ __esModule: true, default: { reset: jest.fn() } }))
jest.mock('react-toastify', () => ({ toast: { error: jest.fn() } }))

const { Response } = jest.requireActual('cross-fetch')
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })

describe('An operation that an organisation refuses', () => {
  const originalLocation = window.location
  let client: typeof import('@/apollo/client').graphQlClient

  beforeEach(() => {
    jest.resetModules()
    process.env.NEXT_PUBLIC_BACKEND_API_BASE = 'https://console.example.com/service'
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { href: '/acme/apps', pathname: '/acme/apps', search: '' },
    })
    jest.spyOn(console, 'log').mockImplementation(() => {})
    // The client asks for a CSRF token as soon as it loads
    require('cross-fetch').default.mockImplementation(async () => json({ csrfToken: 'token' }))
    client = require('@/apollo/client').graphQlClient
  })

  afterEach(() => {
    client.stop()
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    jest.restoreAllMocks()
  })

  const send = async (code: string, context: Record<string, unknown>) => {
    const extensions = { code, organisation_name: 'Acme' }
    require('cross-fetch').default.mockImplementation(async (url: string) =>
      json(
        url.endsWith('/graphql/')
          ? { errors: [{ message: 'Refused', extensions }] }
          : { csrfToken: 'token' }
      )
    )
    const { gql } = require('@apollo/client')
    const mutation = gql`
      mutation Refused {
        __typename
      }
    `
    await expect(client.mutate({ mutation, context })).rejects.toThrow('Refused')
  }

  test.each([
    ['IP_RESTRICTED', '/ip-restricted?org=Acme'],
    ['SSO_REQUIRED', '/'],
    ['ORG_PENDING_DELETION', '/'],
  ])('takes the user to the page that explains %s', async (code, page) => {
    await send(code, {})

    expect(window.location.href).toBe(page)
  })

  // Every page sends these, so moving the user would reload the page forever
  test.each(['IP_RESTRICTED', 'SSO_REQUIRED', 'ORG_PENDING_DELETION', 'OTHER'])(
    'goes unnoticed in the background: %s',
    async (code) => {
      await send(code, { background: true })

      expect(window.location.href).toBe('/acme/apps')
      expect(require('react-toastify').toast.error).not.toHaveBeenCalled()
    }
  )
})
