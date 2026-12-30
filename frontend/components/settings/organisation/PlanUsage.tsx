import clsx from 'clsx'
import Link from 'next/link'
import { ReactNode } from 'react'

/** One kind of account that takes a seat, drawn in its own colour in the seat meter. */
export type SeatSegment = {
  key: string
  label: string
  count: number
  /** Tailwind background class for the segment and its legend dot */
  color: string
  href?: string
}

const total = (segments: SeatSegment[]) => segments.reduce((sum, s) => sum + s.count, 0)

/**
 * Seats used, by kind, as one bar. With a limit the bar's length is the limit, so what is
 * left reads as free seats; without one, the bar shows how the seats in use divide.
 */
export function SeatMeter({
  segments,
  limit,
  size = 'md',
}: {
  segments: SeatSegment[]
  limit?: number | null
  size?: 'sm' | 'md'
}) {
  const used = total(segments)
  const scale = Math.max(limit ?? used, used, 1)
  return (
    <div
      className={clsx(
        'flex w-full gap-px overflow-hidden rounded-full bg-neutral-500/15',
        size === 'sm' ? 'h-1.5' : 'h-2'
      )}
      role="img"
      aria-label={`${used}${limit != null ? ` of ${limit}` : ''} used`}
    >
      {segments
        .filter((segment) => segment.count > 0)
        .map((segment) => (
          <div
            key={segment.key}
            className={clsx(segment.color, 'h-full transition-all ease')}
            style={{ width: `${(segment.count / scale) * 100}%` }}
          />
        ))}
    </div>
  )
}

export function SeatLegend({
  segments,
  limit,
}: {
  segments: SeatSegment[]
  limit?: number | null
}) {
  const free = limit != null ? Math.max(limit - total(segments), 0) : null
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
      {segments.map((segment) => {
        const item = (
          <>
            <span className={clsx('size-2 rounded-full', segment.color)} />
            <span className="text-neutral-500">{segment.label}</span>
            <span className="font-medium tabular-nums text-zinc-900 dark:text-zinc-100">
              {segment.count}
            </span>
          </>
        )
        return segment.href ? (
          <Link
            key={segment.key}
            href={segment.href}
            className="flex items-center gap-1.5 rounded transition ease hover:opacity-80"
          >
            {item}
          </Link>
        ) : (
          <span key={segment.key} className="flex items-center gap-1.5">
            {item}
          </span>
        )
      })}
      {free !== null && (
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-neutral-500/30" />
          <span className="text-neutral-500">Free</span>
          <span className="font-medium tabular-nums text-zinc-900 dark:text-zinc-100">{free}</span>
        </span>
      )}
    </div>
  )
}

/** How close a quota is to its limit, as a small badge; nothing while there is room. */
export function QuotaBadge({ used, limit }: { used: number; limit?: number | null }) {
  if (limit == null || limit <= 0) return null
  const full = used >= limit
  if (!full && used / limit < 0.8) return null
  return (
    <span
      className={clsx(
        'inline-flex items-center rounded-full px-2 py-0.5 text-2xs font-medium whitespace-nowrap',
        full
          ? 'bg-red-500/10 text-red-700 dark:text-red-400'
          : 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
      )}
    >
      {full ? 'Limit reached' : 'Almost full'}
    </span>
  )
}

/** A single-colour meter for a plain quota such as apps or Free's Agents. */
export function QuotaMeter({
  used,
  limit,
  color = 'bg-emerald-500',
}: {
  used: number
  limit: number
  color?: string
}) {
  return (
    <SeatMeter
      size="sm"
      limit={limit}
      segments={[{ key: 'used', label: '', count: used, color }]}
    />
  )
}

export function SectionHeader({
  title,
  description,
  action,
}: {
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div>
        <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{title}</h3>
        {description && <p className="mt-0.5 text-xs text-neutral-500">{description}</p>}
      </div>
      {action}
    </div>
  )
}

export function ManageLink({ href, children = 'Manage' }: { href: string; children?: ReactNode }) {
  return (
    <Link
      href={href}
      className="text-xs font-medium text-emerald-600 hover:text-emerald-500 dark:text-emerald-500 dark:hover:text-emerald-400"
    >
      {children}
    </Link>
  )
}
