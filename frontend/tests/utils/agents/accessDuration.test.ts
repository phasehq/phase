import {
  UNTIL_REVOKED,
  accessEndsGrantArgs,
  accessEndsValue,
  customSeconds,
  describeAccessEnd,
  describeDuration,
  describeExpiry,
  grantDurationResult,
  heldAccessLine,
  heldEndCovers,
  initialGrantDuration,
  keptAccessNote,
  relativeEnd,
  toLocalInputValue,
} from '@/utils/agents/accessDuration'

const NOW = Date.parse('2026-11-14T10:00:00Z')

describe('how long access lasts', () => {
  test('words a duration in its natural unit', () => {
    expect(describeDuration(3600)).toBe('1 hour')
    expect(describeDuration(8 * 3600)).toBe('8 hours')
    expect(describeDuration(7 * 86400)).toBe('7 days')
    expect(describeDuration(300)).toBe('5 minutes')
    expect(describeDuration(5400)).toBe('90 minutes')
    expect(describeDuration(2592000)).toBe('30 days')
  })

  test('words when access ends, and when it ended', () => {
    expect(describeExpiry('2026-11-14T13:00:00Z', NOW)).toBe('Ends in 3 hours')
    expect(describeExpiry('2026-11-14T10:30:00Z', NOW)).toBe('Ends in 30 minutes')
    expect(describeExpiry('2026-11-16T10:00:00Z', NOW)).toBe('Ends in 2 days')
    expect(describeExpiry('2026-11-12T10:00:00Z', NOW)).toBe('Ended 2 days ago')
    expect(describeExpiry(null, NOW)).toBe('')
  })

  test('rounds a span to the nearest whole unit, so a grant just made reads as it was given', () => {
    const ends = (ms: number) => describeExpiry(new Date(NOW + ms).toISOString(), NOW)
    // A moment after granting 7 days, 24 hours and 1 hour.
    expect(ends(7 * 86400_000 - 90_000)).toBe('Ends in 7 days')
    expect(ends(86400_000 - 90_000)).toBe('Ends in 1 day')
    expect(ends(3600_000 - 20_000)).toBe('Ends in 1 hour')
    // Never "60 minutes" or "24 hours": the next unit takes over.
    expect(ends(59.6 * 60_000)).toBe('Ends in 1 hour')
    expect(ends(23.6 * 3600_000)).toBe('Ends in 1 day')
    expect(ends(59.4 * 60_000)).toBe('Ends in 59 minutes')
    expect(ends(36 * 3600_000 + 60_000)).toBe('Ends in 2 days')
    expect(ends(20_000)).toBe('Ends in less than a minute')
    expect(ends(-20_000)).toBe('Ended less than a minute ago')
    expect(ends(-47 * 3600_000)).toBe('Ended 2 days ago')
  })

  test('one wording of how far off an end is, for every place that says it', () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString()
    expect(relativeEnd(at(3 * 3600_000), NOW)).toEqual({ text: 'in 3 hours', past: false })
    expect(relativeEnd(at(-5 * 60_000), NOW)).toEqual({ text: '5 minutes ago', past: true })
    expect(relativeEnd(null, NOW)).toBeNull()
    expect(relativeEnd('soon', NOW)).toBeNull()
  })

  test('words an end as a span and a time', () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString()
    const time = String.raw`\([^()]*\d{4}[^()]*\)`
    expect(describeAccessEnd(at(3 * 86400_000), NOW)).toMatch(new RegExp(`^in 3 days ${time}$`))
    expect(describeAccessEnd(at(7 * 3600_000), NOW)).toMatch(new RegExp(`^in 7 hours ${time}$`))
    expect(describeAccessEnd(at(86400_000), NOW)).toMatch(new RegExp(`^in 1 day ${time}$`))
    // Rounded, not cut short: a 7-day grant made a moment ago still ends in 7 days.
    expect(describeAccessEnd(at(7 * 86400_000 - 90_000), NOW)).toMatch(/^in 7 days /)
    expect(describeAccessEnd(at(-2 * 3600_000), NOW)).toMatch(/^2 hours ago /)
    expect(describeAccessEnd('soon', NOW)).toBe('')
  })

  test('"Access ends" is until revoked by default and a time from now otherwise', () => {
    expect(accessEndsValue(UNTIL_REVOKED, NOW)).toEqual({ expiresAt: null, problem: '' })
    expect(accessEndsValue({ choice: '1h', custom: '' }, NOW).expiresAt).toBe(
      '2026-11-14T11:00:00.000Z'
    )
    expect(accessEndsValue({ choice: '8h', custom: '' }, NOW).expiresAt).toBe(
      '2026-11-14T18:00:00.000Z'
    )
    expect(accessEndsValue({ choice: '24h', custom: '' }, NOW).expiresAt).toBe(
      '2026-11-15T10:00:00.000Z'
    )
    expect(accessEndsValue({ choice: '7d', custom: '' }, NOW).expiresAt).toBe(
      '2026-11-21T10:00:00.000Z'
    )
  })

  test('a custom end must be a time in the future', () => {
    expect(accessEndsValue({ choice: 'custom', custom: '' }, NOW).problem).toMatch(/Choose when/)
    expect(accessEndsValue({ choice: 'custom', custom: '2020-01-01T00:00' }, NOW).problem).toMatch(
      /future/
    )
    const future = accessEndsValue({ choice: 'custom', custom: '2026-11-20T12:00' }, NOW)
    expect(future.problem).toBe('')
    expect(future.expiresAt).toMatch(/^2026-11-20/)
  })

  test('a custom end is at most 30 days away', () => {
    const at = (days: number) => toLocalInputValue(new Date(NOW + days * 86400_000))
    expect(accessEndsValue({ choice: 'custom', custom: at(30) }, NOW).problem).toBe('')
    const beyond = accessEndsValue({ choice: 'custom', custom: at(31) }, NOW)
    expect(beyond.expiresAt).toBeNull()
    expect(beyond.problem).toBe('Choose a time in the next 30 days, or until revoked for longer.')
    // Never sent as no expiry.
    expect(accessEndsGrantArgs({ choice: 'custom', custom: at(31) }, NOW).args).toBeNull()
  })

  test('a choice that is not one of the offered ones is a problem, never until revoked', () => {
    for (const choice of ['requested', 'constructor', ''])
      expect(accessEndsValue({ choice: choice as 'requested', custom: '' }, NOW)).toEqual({
        expiresAt: null,
        problem: 'Choose when access ends.',
      })
  })
})

describe('an approval for access the Workflow already has', () => {
  const chosen = (value: Parameters<typeof grantDurationResult>[0]) =>
    grantDurationResult(value, 3600, { allowUntilRevoked: true })
  const hour = chosen({ choice: '1h', amount: '1', unit: 'hours' })
  const week = chosen({ choice: '7d', amount: '7', unit: 'days' })
  const forever = chosen({ choice: 'forever', amount: '1', unit: 'hours' })
  const keep = chosen({ choice: 'keep', amount: '1', unit: 'hours' })
  const inDays = (days: number) => ({ expiresAt: new Date(NOW + days * 86400_000).toISOString() })
  const UNTIL_REVOKED_HELD = { expiresAt: null }

  test('the duration starts at what is held when that outlasts what was asked', () => {
    // Held until revoked: nothing the Agent asks for is longer.
    expect(initialGrantDuration(3600, true, null, UNTIL_REVOKED_HELD, NOW).choice).toBe('forever')
    // Held for 3 more days, asked for an hour: keep the end it has.
    expect(initialGrantDuration(3600, true, null, inDays(3), NOW).choice).toBe('keep')
    // The organisation default stands in for a request that named no duration.
    expect(initialGrantDuration(null, true, 3600, inDays(3), NOW).choice).toBe('keep')
  })

  test('it starts at what was asked when that is longer, or nothing is held', () => {
    expect(initialGrantDuration(7 * 86400, true, null, inDays(3), NOW).choice).toBe('7d')
    expect(initialGrantDuration(3600, true, null, inDays(-1), NOW).choice).toBe('1h')
    expect(initialGrantDuration(3600, true, null, null, NOW).choice).toBe('1h')
    expect(heldEndCovers(inDays(3), 3600, NOW)).toBe(true)
    expect(heldEndCovers(inDays(3), 7 * 86400, NOW)).toBe(false)
    expect(heldEndCovers(UNTIL_REVOKED_HELD, 3600, NOW)).toBe(false)
    expect(heldEndCovers(null, 3600, NOW)).toBe(false)
  })

  test('keeping the end sends no duration, so the server changes nothing', () => {
    expect(keep).toEqual({ args: {}, seconds: null, problem: '' })
  })

  test('says what the Workflow already has', () => {
    expect(heldAccessLine(UNTIL_REVOKED_HELD, NOW)).toBe(
      'This Workflow already has this access until revoked.'
    )
    expect(heldAccessLine(inDays(3), NOW)).toMatch(
      /^This Workflow already has this access, ending in 3 days \(.*\d{4}.*\)\.$/
    )
    expect(heldAccessLine(null, NOW)).toBe('')
  })

  test('says a shorter choice changes nothing, and where to end access sooner', () => {
    const note =
      "Approving for a shorter time does not shorten it. To end it sooner, use Manage on the Agent's Workflows tab."
    expect(keptAccessNote(UNTIL_REVOKED_HELD, hour, NOW)).toBe(note)
    expect(keptAccessNote(UNTIL_REVOKED_HELD, week, NOW)).toBe(note)
    expect(keptAccessNote(inDays(3), hour, NOW)).toBe(note)
  })

  test('says nothing when the choice keeps or extends the access, or there is none', () => {
    expect(keptAccessNote(inDays(3), week, NOW)).toBe('')
    expect(keptAccessNote(inDays(3), forever, NOW)).toBe('')
    expect(keptAccessNote(inDays(3), keep, NOW)).toBe('')
    expect(keptAccessNote(UNTIL_REVOKED_HELD, forever, NOW)).toBe('')
    expect(keptAccessNote(null, hour, NOW)).toBe('')
    // A choice that cannot be sent has its own message.
    expect(
      keptAccessNote(
        UNTIL_REVOKED_HELD,
        chosen({ choice: 'custom', amount: '', unit: 'days' }),
        NOW
      )
    ).toBe('')
  })
})

describe('what a new grant is sent with', () => {
  test('until revoked sends no expiry, and a span sends a time from now', () => {
    expect(accessEndsGrantArgs(UNTIL_REVOKED, NOW)).toEqual({ args: {}, problem: '' })
    expect(accessEndsGrantArgs({ choice: '1h', custom: '' }, NOW)).toEqual({
      args: { expiresAt: '2026-11-14T11:00:00.000Z' },
      problem: '',
    })
  })

  test('a custom time sends that time while it is still ahead', () => {
    const custom = { choice: 'custom' as const, custom: '2026-11-14T10:05' }
    const at = new Date(custom.custom).valueOf()

    expect(accessEndsGrantArgs(custom, at - 60_000)).toEqual({
      args: { expiresAt: new Date(at).toISOString() },
      problem: '',
    })
  })

  test('a custom time that has passed since it was picked sends nothing at all', () => {
    const custom = { choice: 'custom' as const, custom: '2026-11-14T10:05' }
    const at = new Date(custom.custom).valueOf()

    // Not `{}`: that would be a grant with no expiry.
    for (const now of [at, at + 1, at + 3600_000])
      expect(accessEndsGrantArgs(custom, now)).toEqual({
        args: null,
        problem: 'Choose a time in the future.',
      })
  })

  test('a custom time that was never filled in, or cannot be read, sends nothing', () => {
    for (const custom of ['', 'soon'])
      expect(accessEndsGrantArgs({ choice: 'custom', custom }, NOW)).toEqual({
        args: null,
        problem: 'Choose when access ends.',
      })
  })

  test('a choice that is not one of the offered ones sends nothing', () => {
    expect(accessEndsGrantArgs({ choice: 'requested', custom: '' }, NOW)).toEqual({
      args: null,
      problem: 'Choose when access ends.',
    })
  })
})

describe('the duration an approval grants', () => {
  test('starts at the requested duration, on a standard choice when it is one', () => {
    expect(initialGrantDuration(3600, true).choice).toBe('1h')
    expect(initialGrantDuration(86400, true).choice).toBe('24h')
    const odd = initialGrantDuration(5400, true)
    expect(odd).toMatchObject({ choice: 'requested', amount: '90', unit: 'minutes' })
    expect(initialGrantDuration(null, true).choice).toBe('forever')
    // An allow cannot be until revoked, so it does not start there.
    expect(initialGrantDuration(null, false).choice).toBe('1h')
  })

  test('sends the requested duration as it is', () => {
    const start = initialGrantDuration(5400, true)
    expect(grantDurationResult(start, 5400, { allowUntilRevoked: true })).toEqual({
      args: { durationSeconds: 5400 },
      seconds: 5400,
      problem: '',
    })
  })

  test('sends a chosen standard duration, a custom one, or until revoked', () => {
    const base = initialGrantDuration(3600, true)
    expect(
      grantDurationResult({ ...base, choice: '7d' }, 3600, { allowUntilRevoked: true }).args
    ).toEqual({
      durationSeconds: 604800,
    })
    expect(
      grantDurationResult({ choice: 'custom', amount: '3', unit: 'hours' }, 3600, {
        allowUntilRevoked: true,
      }).args
    ).toEqual({ durationSeconds: 10800 })
    expect(
      grantDurationResult({ ...base, choice: 'forever' }, 3600, { allowUntilRevoked: true }).args
    ).toEqual({
      untilRevoked: true,
    })
  })

  test('refuses until revoked where access always ends', () => {
    const result = grantDurationResult(
      { ...initialGrantDuration(3600, false), choice: 'forever' },
      3600,
      {
        allowUntilRevoked: false,
      }
    )
    expect(result.args).toBeNull()
    expect(result.problem).toMatch(/always ends/)
  })

  test('holds a custom duration to 5 minutes at least and 30 days at most', () => {
    const custom = (amount: string, unit: 'minutes' | 'hours' | 'days') =>
      ({ choice: 'custom', amount, unit }) as const
    expect(
      grantDurationResult(custom('4', 'minutes'), 3600, { allowUntilRevoked: true }).problem
    ).toMatch(/at least 5 minutes/)
    expect(
      grantDurationResult(custom('30', 'days'), 3600, { allowUntilRevoked: true }).args
    ).toEqual({ durationSeconds: 30 * 86400 })
    expect(
      grantDurationResult(custom('720', 'hours'), 3600, { allowUntilRevoked: false }).args
    ).toEqual({ durationSeconds: 30 * 86400 })
    const beyond = grantDurationResult(custom('31', 'days'), 3600, { allowUntilRevoked: true })
    expect(beyond.args).toBeNull()
    expect(beyond.problem).toBe('Access lasts at most 30 days. Choose until revoked for longer.')
    // Where access always ends, until revoked is not offered as the way out.
    expect(
      grantDurationResult(custom('721', 'hours'), 3600, { allowUntilRevoked: false }).problem
    ).toBe('Access lasts at most 30 days.')
    expect(
      grantDurationResult(custom('', 'days'), 3600, { allowUntilRevoked: true }).problem
    ).toMatch(/whole number/)
    expect(customSeconds('1.5', 'hours')).toBeNull()
  })
})
