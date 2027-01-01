import { fetchConsoleVersion } from '@/hooks/useConsoleVersion'
import { getHealth, isCloudHosted } from '@/utils/appConfig'

jest.mock('@/utils/appConfig', () => ({ getHealth: jest.fn(), isCloudHosted: jest.fn() }))

const mockGetHealth = getHealth as jest.Mock
const mockIsCloudHosted = isCloudHosted as jest.Mock
const mockFetch = jest.fn()

const releases = (...tags: string[]) => ({
  ok: true,
  json: async () =>
    tags.map((tag) => ({
      tag_name: tag,
      html_url: `https://github.com/phasehq/phase/releases/tag/${tag}`,
    })),
})

describe('fetchConsoleVersion', () => {
  beforeEach(() => {
    mockGetHealth.mockReset().mockResolvedValue({ version: 'v2.89.0' })
    mockIsCloudHosted.mockReset().mockReturnValue(false)
    mockFetch.mockReset()
    globalThis.fetch = mockFetch as unknown as typeof fetch
  })

  it('is only the running version on the hosted Console, without asking GitHub', async () => {
    mockIsCloudHosted.mockReturnValue(true)
    expect(await fetchConsoleVersion()).toEqual({ version: 'v2.89.0' })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('offers no update when the newest release is the one running', async () => {
    mockFetch.mockResolvedValue(releases('v2.89.0'))
    expect(await fetchConsoleVersion()).toEqual({ version: 'v2.89.0' })
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/phasehq/phase/releases?per_page=1'
    )
  })

  it('offers the newest release when it is not the one running', async () => {
    mockFetch.mockResolvedValue(releases('v2.90.0'))
    expect(await fetchConsoleVersion()).toEqual({
      version: 'v2.89.0',
      update: {
        version: 'v2.90.0',
        url: 'https://github.com/phasehq/phase/releases/tag/v2.90.0',
      },
    })
  })

  it('still gives the running version when GitHub cannot be reached or refuses', async () => {
    mockFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await fetchConsoleVersion()).toEqual({ version: 'v2.89.0' })

    mockFetch.mockResolvedValue({ ok: false, json: async () => ({ message: 'rate limited' }) })
    expect(await fetchConsoleVersion()).toEqual({ version: 'v2.89.0' })

    mockFetch.mockResolvedValue(releases())
    expect(await fetchConsoleVersion()).toEqual({ version: 'v2.89.0' })
  })

  it('fails when the Console cannot say its own version', async () => {
    mockGetHealth.mockRejectedValue(new Error('Failed to fetch data'))
    await expect(fetchConsoleVersion()).rejects.toThrow('Failed to fetch data')
  })
})
