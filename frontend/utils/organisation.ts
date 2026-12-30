import { DELETION_GRACE_PERIOD_HOURS } from '@/constants'

/**
 * Calculate the number of seats still available on an organisation plan.
 *
 * A null/undefined seatLimit means the plan has no seat cap (e.g. the
 * self-hosted free plan), in which case the available seats are unlimited.
 *
 * @param seatLimit Total seats allowed by the plan, or null/undefined for unlimited.
 * @param seatsUsed Seats currently consumed (members + valid invites, plus service accounts and
 *   Agents where they take seats).
 *
 * @return Remaining seats, or Infinity when the plan is uncapped.
 */
export const getAvailableSeats = (
  seatLimit?: number | null,
  seatsUsed?: number | null
): number => {
  if (seatLimit == null) return Infinity
  return seatLimit - (seatsUsed ?? 0)
}

type AgentQuota = {
  maxAgents?: number | null
  agentCount?: number | null
  seatLimit?: number | null
  seatsUsed?: { total?: number | null } | null
}

/**
 * Why the organisation cannot add an Agent, or null when it can. Free has its own Agent limit;
 * on Pro and Enterprise each Agent takes a seat, so a seat must be free where seats are limited.
 */
export const agentQuotaReached = (plan?: AgentQuota | null): 'plan' | 'seats' | null => {
  if (!plan) return null
  if (typeof plan.maxAgents === 'number')
    return (plan.agentCount ?? 0) >= plan.maxAgents ? 'plan' : null
  return getAvailableSeats(plan.seatLimit, plan.seatsUsed?.total) <= 0 ? 'seats' : null
}

/** When an organisation pending deletion will be deleted, in the viewer's locale. */
export const formatDeletionDate = (date: string) =>
  new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/** When an app or environment scheduled for deletion now would be deleted. */
export const scheduledDeletionDate = (now: number = Date.now()) =>
  formatDeletionDate(new Date(now + DELETION_GRACE_PERIOD_HOURS * 60 * 60 * 1000).toISOString())
