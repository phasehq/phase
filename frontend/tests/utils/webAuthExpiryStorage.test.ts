import {
  getWebAuthExpiry,
  setDeviceKey,
  setMemberDeviceKey,
  setWebAuthExpiry,
} from '@/utils/localStorage'
import { isWebAuthLifetime } from '@/utils/webAuthV2'

const KEY = 'phaseWebAuthExpiry'
const DAY = 86400

const stored = () => JSON.parse(localStorage.getItem(KEY) ?? 'null')

beforeEach(() => {
  localStorage.clear()
})

describe('the saved expiry of the CLI login approval page', () => {
  test('there is none to begin with', () => {
    expect(getWebAuthExpiry('member-1')).toBeNull()
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  test('is kept as a list of { memberId, lifetime } under its own key', () => {
    setWebAuthExpiry('member-1', 7 * DAY)
    expect(stored()).toEqual([{ memberId: 'member-1', lifetime: 7 * DAY }])
    expect(getWebAuthExpiry('member-1')).toBe(7 * DAY)
  })

  test('is kept apart for each organisation membership', () => {
    setWebAuthExpiry('member-1', 7 * DAY)
    setWebAuthExpiry('member-2', 30 * DAY)
    expect(getWebAuthExpiry('member-1')).toBe(7 * DAY)
    expect(getWebAuthExpiry('member-2')).toBe(30 * DAY)
    expect(getWebAuthExpiry('member-3')).toBeNull()
  })

  test('a new choice replaces the old one', () => {
    setWebAuthExpiry('member-1', 7 * DAY)
    setWebAuthExpiry('member-2', 30 * DAY)
    setWebAuthExpiry('member-1', 90 * DAY)
    expect(getWebAuthExpiry('member-1')).toBe(90 * DAY)
    expect(getWebAuthExpiry('member-2')).toBe(30 * DAY)
    expect(stored()).toHaveLength(2)
  })

  test('Never is saved as 0', () => {
    setWebAuthExpiry('member-1', 0)
    expect(stored()).toEqual([{ memberId: 'member-1', lifetime: 0 }])
    expect(getWebAuthExpiry('member-1')).toBe(0)
  })

  test.each([59, -1, 1.5, 315360001, NaN, Infinity, '3600', null, undefined])(
    'a value out of range is not saved: %p',
    (lifetime) => {
      setWebAuthExpiry('member-1', 7 * DAY)
      setWebAuthExpiry('member-1', lifetime as number)
      expect(getWebAuthExpiry('member-1')).toBe(7 * DAY)
    }
  )

  test('nothing is saved without a member', () => {
    setWebAuthExpiry('', 7 * DAY)
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  test.each([
    ['not JSON', '{{{'],
    ['not a list', JSON.stringify({ memberId: 'member-1', lifetime: 7 * DAY })],
    ['null', 'null'],
    ['a number', '604800'],
    ['a list of something else', JSON.stringify(['member-1', 604800, null])],
    ['a lifetime as text', JSON.stringify([{ memberId: 'member-1', lifetime: '604800' }])],
    ['a lifetime too short', JSON.stringify([{ memberId: 'member-1', lifetime: 59 }])],
    ['a lifetime too long', JSON.stringify([{ memberId: 'member-1', lifetime: 315360001 }])],
    ['a lifetime that is not whole', JSON.stringify([{ memberId: 'member-1', lifetime: 60.5 }])],
    ['a negative lifetime', JSON.stringify([{ memberId: 'member-1', lifetime: -1 }])],
    ['no lifetime', JSON.stringify([{ memberId: 'member-1' }])],
    ['a member id that is not text', JSON.stringify([{ memberId: 1, lifetime: 604800 }])],
  ])('what is stored is ignored when it is %s', (_name, raw) => {
    localStorage.setItem(KEY, raw)
    expect(getWebAuthExpiry('member-1')).toBeNull()
  })

  test('a malformed entry does not hide a good one', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify([
        { memberId: 'member-1', lifetime: 59 },
        null,
        { memberId: 'member-1', lifetime: 30 * DAY },
        { memberId: 'member-2', lifetime: 7 * DAY },
      ])
    )
    expect(getWebAuthExpiry('member-1')).toBe(30 * DAY)
    expect(getWebAuthExpiry('member-2')).toBe(7 * DAY)
  })

  test('saving drops what could not be read and keeps the rest', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify([{ memberId: 'member-2', lifetime: 7 * DAY }, 'junk', { memberId: 'x' }])
    )
    setWebAuthExpiry('member-1', 0)
    expect(stored()).toEqual([
      { memberId: 'member-2', lifetime: 7 * DAY },
      { memberId: 'member-1', lifetime: 0 },
    ])

    localStorage.setItem(KEY, 'not json')
    setWebAuthExpiry('member-1', DAY)
    expect(stored()).toEqual([{ memberId: 'member-1', lifetime: DAY }])
  })

  test('shares nothing with the other entries kept in this browser', () => {
    setDeviceKey('user-1', 'aa')
    setMemberDeviceKey('member-1', 'bb')
    const before = { ...localStorage }

    setWebAuthExpiry('member-1', 7 * DAY)

    for (const [key, value] of Object.entries(before)) expect(localStorage.getItem(key)).toBe(value)
    expect(Object.keys({ ...localStorage }).sort()).toEqual([...Object.keys(before), KEY].sort())
    expect(localStorage.getItem(KEY)).not.toContain('aa')
    expect(localStorage.getItem(KEY)).not.toContain('bb')
  })

  test('a browser that refuses storage is not an error', () => {
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    const getItem = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    try {
      expect(() => setWebAuthExpiry('member-1', DAY)).not.toThrow()
      expect(getWebAuthExpiry('member-1')).toBeNull()
    } finally {
      setItem.mockRestore()
      getItem.mockRestore()
    }
  })

  test('accepts exactly the lifetimes the page can send', () => {
    for (const lifetime of [0, 1, 59, 60, 61, DAY, 315360000, 315360001, -60, 0.5]) {
      localStorage.clear()
      setWebAuthExpiry('member-1', lifetime)
      expect(getWebAuthExpiry('member-1') !== null).toBe(isWebAuthLifetime(lifetime))
    }
  })
})

describe('the organisation chosen last on the approval page', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const storage = require('@/utils/localStorage') as typeof import('@/utils/localStorage')

  beforeEach(() => localStorage.clear())

  test('is kept per user, in its own entry', () => {
    storage.setWebAuthOrganisation('user-1', 'org-1')
    storage.setWebAuthOrganisation('user-2', 'org-2')
    storage.setWebAuthOrganisation('user-1', 'org-3')
    expect(storage.getWebAuthOrganisation('user-1')).toBe('org-3')
    expect(storage.getWebAuthOrganisation('user-2')).toBe('org-2')
    expect(storage.getWebAuthOrganisation('user-9')).toBeNull()
    expect(Object.keys(localStorage)).toEqual(['phaseWebAuthOrganisation'])
  })

  test('nothing malformed is read or saved', () => {
    storage.setWebAuthOrganisation('', 'org-1')
    storage.setWebAuthOrganisation('user-1', '')
    expect(localStorage.getItem('phaseWebAuthOrganisation')).toBeNull()
    localStorage.setItem('phaseWebAuthOrganisation', 'not json')
    expect(storage.getWebAuthOrganisation('user-1')).toBeNull()
    localStorage.setItem('phaseWebAuthOrganisation', JSON.stringify([{ userId: 'user-1' }]))
    expect(storage.getWebAuthOrganisation('user-1')).toBeNull()
    storage.setWebAuthOrganisation('user-1', 'org-1')
    expect(storage.getWebAuthOrganisation('user-1')).toBe('org-1')
  })
})
