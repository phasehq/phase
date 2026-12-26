/**
 * How long access lasts: the choices a member sees and how an expiry is worded. Bounds
 * mirror the backend's: access with an end lasts 300 seconds to 30 days.
 */

export const MIN_DURATION_SECONDS = 300

const HOUR = 3600
const DAY = 86400

/** The longest access with an end, asked for or granted. Longer access is until revoked. */
export const MAX_DURATION_SECONDS = 30 * DAY

export const DURATION_CHOICES = [
  { value: '1h', label: '1 hour', seconds: HOUR },
  { value: '8h', label: '8 hours', seconds: 8 * HOUR },
  { value: '24h', label: '24 hours', seconds: DAY },
  { value: '7d', label: '7 days', seconds: 7 * DAY },
] as const

export type DurationChoice =
  | 'forever'
  | 'requested'
  | 'custom'
  // Leave the end of access the Workflow already has as it is.
  | 'keep'
  | (typeof DURATION_CHOICES)[number]['value']

export const DURATION_UNITS = [
  { value: 'minutes', label: 'minutes', seconds: 60 },
  { value: 'hours', label: 'hours', seconds: HOUR },
  { value: 'days', label: 'days', seconds: DAY },
] as const
export type DurationUnit = (typeof DURATION_UNITS)[number]['value']

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** 3600 is "1 hour", 90 minutes stays "90 minutes", 2592000 is "30 days". */
export const describeDuration = (seconds: number): string => {
  if (seconds % DAY === 0) return plural(seconds / DAY, 'day')
  if (seconds % HOUR === 0) return plural(seconds / HOUR, 'hour')
  if (seconds % 60 === 0) return plural(seconds / 60, 'minute')
  return plural(seconds, 'second')
}

/** A span to the nearest whole unit, in the largest unit that fits: 59.6 minutes is "1 hour". */
const span = (seconds: number) => {
  const minutes = Math.round(seconds / 60)
  if (minutes < 1) return 'less than a minute'
  if (minutes < 60) return plural(minutes, 'minute')
  const hours = Math.round(seconds / HOUR)
  if (hours < 24) return plural(hours, 'hour')
  return plural(Math.round(seconds / DAY), 'day')
}

/**
 * How far off an end is, and on which side of now: "in 3 hours", "2 days ago". Every place
 * that says when access ends words it with this, so they agree. Null for no time at all.
 */
export const relativeEnd = (
  expiresAt?: string | null,
  now = Date.now()
): { text: string; past: boolean } | null => {
  const at = expiresAt ? Date.parse(expiresAt) : NaN
  if (Number.isNaN(at)) return null
  const seconds = Math.round((at - now) / 1000)
  return seconds > 0
    ? { text: `in ${span(seconds)}`, past: false }
    : { text: `${span(-seconds)} ago`, past: true }
}

/** "Ends in 3 hours", "Ended 2 days ago"; '' when there is no expiry. */
export const describeExpiry = (expiresAt?: string | null, now = Date.now()): string => {
  const end = relativeEnd(expiresAt, now)
  return end ? `${end.past ? 'Ended' : 'Ends'} ${end.text}` : ''
}

/** When access ends, as a span and as a time: "in 3 days (26 Dec 2026, 14:00)". */
export const describeAccessEnd = (expiresAt: string, now = Date.now()): string => {
  const end = relativeEnd(expiresAt, now)
  if (!end) return ''
  return `${end.text} (${new Date(expiresAt).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })})`
}

/** Access a Workflow already has through the Connection an approval renews or reuses. */
export type HeldAccess = { expiresAt: string | null }

/**
 * Whether access the Workflow already has, and that has an end, lasts at least as long as
 * what is asked: approving then has nothing to add, and keeping that end is the default.
 */
export const heldEndCovers = (
  held: HeldAccess | null | undefined,
  askedSeconds: number | null | undefined,
  now = Date.now()
): boolean => {
  const end = held?.expiresAt ? Date.parse(held.expiresAt) : NaN
  if (Number.isNaN(end) || end <= now) return false
  return typeof askedSeconds === 'number' && end >= now + askedSeconds * 1000
}

/** "This Workflow already has this access until revoked.", for an approval that meets some. */
export const heldAccessLine = (held: HeldAccess | null | undefined, now = Date.now()): string => {
  if (!held) return ''
  if (held.expiresAt === null) return 'This Workflow already has this access until revoked.'
  const end = describeAccessEnd(held.expiresAt, now)
  return end ? `This Workflow already has this access, ending ${end}.` : ''
}

/**
 * Said when the approver picks less than the Workflow already has: approving only ever
 * moves the end of access later, so that choice changes nothing. '' otherwise.
 */
export const keptAccessNote = (
  held: HeldAccess | null | undefined,
  chosen: GrantDurationResult,
  now = Date.now()
): string => {
  if (!held || !chosen.args || !('durationSeconds' in chosen.args)) return ''
  const end = held.expiresAt ? Date.parse(held.expiresAt) : null
  if (end !== null && (Number.isNaN(end) || end <= now + chosen.args.durationSeconds * 1000))
    return ''
  return "Approving for a shorter time does not shorten it. To end it sooner, use Manage on the Agent's Workflows tab."
}

// --- The "Access ends" field of a grant ----------------------------------

export type AccessEnds = { choice: DurationChoice; custom: string }

/** Until revoked unless something else is picked. */
export const UNTIL_REVOKED: AccessEnds = { choice: 'forever', custom: '' }

/** A `datetime-local` value is the member's local time, without a zone. */
export const toLocalInputValue = (date: Date): string => {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

/**
 * The expiry an "Access ends" choice stands for: an ISO time, or null for
 * until revoked. `problem` says why a custom time cannot be used.
 */
export const accessEndsValue = (
  ends: AccessEnds,
  now = Date.now()
): { expiresAt: string | null; problem: string } => {
  if (ends.choice === 'forever') return { expiresAt: null, problem: '' }
  if (ends.choice === 'custom') {
    const at = ends.custom ? new Date(ends.custom).valueOf() : NaN
    if (Number.isNaN(at)) return { expiresAt: null, problem: 'Choose when access ends.' }
    if (at <= now) return { expiresAt: null, problem: 'Choose a time in the future.' }
    if (at - now > MAX_DURATION_SECONDS * 1000)
      return {
        expiresAt: null,
        problem: `Choose a time in the next ${describeDuration(MAX_DURATION_SECONDS)}, or until revoked for longer.`,
      }
    return { expiresAt: new Date(at).toISOString(), problem: '' }
  }
  const preset = DURATION_CHOICES.find((choice) => choice.value === ends.choice)
  // Only "until revoked" may stand for no expiry.
  if (!preset) return { expiresAt: null, problem: 'Choose when access ends.' }
  return { expiresAt: new Date(now + preset.seconds * 1000).toISOString(), problem: '' }
}

/**
 * What an "Access ends" choice sends with a new grant: no expiry for until revoked, the
 * time otherwise. `args` is null when the choice cannot be used, so a custom time that has
 * passed since it was picked is refused and never sent as no expiry.
 */
export const accessEndsGrantArgs = (
  ends: AccessEnds,
  now = Date.now()
): { args: { expiresAt?: string } | null; problem: string } => {
  if (ends.choice === 'forever') return { args: {}, problem: '' }
  const { expiresAt, problem } = accessEndsValue(ends, now)
  if (!expiresAt) return { args: null, problem: problem || 'Choose when access ends.' }
  return { args: { expiresAt }, problem: '' }
}

// --- The "Grant access for" field of an approval -------------------------

export type GrantDuration = {
  choice: DurationChoice
  amount: string
  unit: DurationUnit
}

/** A duration as the largest unit that holds it exactly, for an amount and unit input. */
export const splitDuration = (seconds: number): { amount: number; unit: DurationUnit } => {
  if (seconds % DAY === 0) return { amount: seconds / DAY, unit: 'days' }
  if (seconds % HOUR === 0) return { amount: seconds / HOUR, unit: 'hours' }
  return { amount: Math.max(1, Math.round(seconds / 60)), unit: 'minutes' }
}

/**
 * Starting value: the requested duration, or the organisation default when none was
 * asked. Falls back to until revoked, or one hour where that is refused.
 */
export const initialGrantDuration = (
  requestedSeconds: number | null | undefined,
  allowUntilRevoked: boolean,
  fallbackSeconds?: number | null,
  held?: HeldAccess | null,
  now = Date.now()
): GrantDuration => {
  // Access the Workflow already has, and that outlasts what is asked, is what approving
  // leaves in place: the control starts there, so nothing reads as being cut short.
  if (held) {
    const asked =
      typeof requestedSeconds === 'number' && requestedSeconds > 0
        ? requestedSeconds
        : fallbackSeconds
    if (held.expiresAt === null && allowUntilRevoked)
      return { choice: 'forever', amount: '1', unit: 'hours' }
    if (heldEndCovers(held, asked, now)) return { choice: 'keep', amount: '1', unit: 'hours' }
  }
  if (typeof requestedSeconds !== 'number' || requestedSeconds <= 0) {
    if (typeof fallbackSeconds === 'number' && fallbackSeconds > 0) {
      const { amount, unit } = splitDuration(fallbackSeconds)
      const standard = DURATION_CHOICES.find((choice) => choice.seconds === fallbackSeconds)
      return { choice: standard ? standard.value : 'custom', amount: String(amount), unit }
    }
    return {
      choice: allowUntilRevoked ? 'forever' : '1h',
      amount: '1',
      unit: 'hours',
    }
  }
  const { amount, unit } = splitDuration(requestedSeconds)
  const standard = DURATION_CHOICES.find((choice) => choice.seconds === requestedSeconds)
  return {
    choice: standard ? standard.value : 'requested',
    amount: String(amount),
    unit,
  }
}

/** The seconds a custom amount and unit stand for, or null when it is not a whole number. */
export const customSeconds = (amount: string, unit: DurationUnit): number | null => {
  if (!/^\d{1,9}$/.test(amount.trim())) return null
  const size = DURATION_UNITS.find((candidate) => candidate.value === unit)?.seconds ?? 60
  return Number(amount.trim()) * size
}

export type GrantDurationResult = {
  /**
   * The mutation arguments: a duration, until revoked, or none at all to keep the end the
   * access has (the server then takes what was asked, which never brings an end forward).
   */
  args: { durationSeconds: number } | { untilRevoked: true } | Record<string, never> | null
  seconds: number | null
  problem: string
}

/** What the approver's choice sends: a duration within the bounds, or until revoked. */
export const grantDurationResult = (
  value: GrantDuration,
  requestedSeconds: number | null | undefined,
  options: { allowUntilRevoked: boolean }
): GrantDurationResult => {
  if (value.choice === 'forever') {
    if (!options.allowUntilRevoked)
      return { args: null, seconds: null, problem: 'This access always ends.' }
    return { args: { untilRevoked: true }, seconds: null, problem: '' }
  }
  if (value.choice === 'keep') return { args: {}, seconds: null, problem: '' }
  let seconds: number | null = null
  if (value.choice === 'requested') seconds = requestedSeconds ?? null
  else if (value.choice === 'custom') seconds = customSeconds(value.amount, value.unit)
  else seconds = DURATION_CHOICES.find((choice) => choice.value === value.choice)?.seconds ?? null
  if (seconds === null)
    return { args: null, seconds: null, problem: 'Enter a whole number for the duration.' }
  if (seconds < MIN_DURATION_SECONDS)
    return {
      args: null,
      seconds,
      problem: `Access lasts at least ${describeDuration(MIN_DURATION_SECONDS)}.`,
    }
  if (seconds > MAX_DURATION_SECONDS)
    return {
      args: null,
      seconds,
      problem: `Access lasts at most ${describeDuration(MAX_DURATION_SECONDS)}.${
        options.allowUntilRevoked ? ' Choose until revoked for longer.' : ''
      }`,
    }
  return { args: { durationSeconds: seconds }, seconds, problem: '' }
}
