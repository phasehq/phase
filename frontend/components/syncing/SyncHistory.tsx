import { ApiEnvironmentSyncEventStatusChoices, EnvironmentSyncEventType } from '@/apollo/graphql'
import { JsonBlock } from '@/components/common/JsonBlock'
import { hasUnsafeInteger, splitJson, TextOrJson } from '@/utils/json'
import { relativeTimeFromDates } from '@/utils/time'
import { SyncStatusIndicator } from './SyncStatusIndicator'
import { Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react'
import clsx from 'clsx'
import { FaChevronRight } from 'react-icons/fa'

/** What a run logged: often a sentence that ends in the provider's response, as JSON */
const logParts = (meta: string): TextOrJson[] => {
  let parsed
  try {
    parsed = JSON.parse(meta)
  } catch (e) {
    return [{ text: meta }]
  }
  if (!parsed) return [{ text: 'No logs available' }]
  const log = parsed.message || parsed.error || parsed
  if (typeof log !== 'object') return splitJson(String(log))
  return hasUnsafeInteger(meta) ? [{ text: meta }] : [{ json: log }]
}

const RunLog = ({ meta }: { meta: string }) => (
  <div className="space-y-1.5">
    {logParts(meta).map((part, index) =>
      'json' in part ? (
        <JsonBlock key={index} data={part.json} wrap />
      ) : (
        <pre
          key={index}
          className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words font-mono text-2xs leading-5 text-zinc-800 dark:text-zinc-200"
        >
          {part.text}
        </pre>
      )
    )}
  </div>
)

const isPending = (event: EnvironmentSyncEventType) =>
  event.status === ApiEnvironmentSyncEventStatusChoices.InProgress ||
  event.status === ApiEnvironmentSyncEventStatusChoices.Queued

const duration = (event: EnvironmentSyncEventType) => {
  if (!event.completedAt || isPending(event)) return null
  const ms = new Date(event.completedAt).getTime() - new Date(event.createdAt).getTime()
  if (!(ms >= 0)) return null
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

const SyncLogRow = (props: { event: EnvironmentSyncEventType; defaultOpen?: boolean }) => {
  const { event, defaultOpen } = props
  const took = duration(event)

  return (
    <Disclosure as="li" defaultOpen={defaultOpen}>
      {({ open }) => (
        <>
          <DisclosureButton
            className={clsx(
              'flex w-full items-center gap-3 px-3 py-2 text-left text-xs transition-colors focus:outline-none data-[focus]:bg-zinc-200/70 dark:data-[focus]:bg-zinc-700/50',
              open
                ? 'bg-zinc-200/70 dark:bg-zinc-700/40'
                : 'hover:bg-zinc-200/50 dark:hover:bg-zinc-700/30'
            )}
          >
            <FaChevronRight
              aria-hidden
              className={clsx(
                'shrink-0 text-[9px] text-neutral-500 transition-transform duration-200',
                open && 'rotate-90'
              )}
            />
            <span className="w-24 shrink-0">
              <SyncStatusIndicator status={event.status} showLabel />
            </span>
            <span
              className="min-w-0 flex-1 truncate text-zinc-700 dark:text-zinc-300"
              title={new Date(event.createdAt).toLocaleString()}
            >
              {relativeTimeFromDates(new Date(event.createdAt))}
            </span>
            {took && (
              <span className="shrink-0 tabular-nums text-neutral-500" title="Time taken">
                {took}
              </span>
            )}
          </DisclosureButton>
          {/* A grid row eases between none and the log's own height */}
          <DisclosurePanel
            transition
            className="grid grid-rows-[1fr] transition-[grid-template-rows,opacity] duration-200 ease-out data-[closed]:grid-rows-[0fr] data-[closed]:opacity-0 motion-reduce:transition-none"
          >
            <div className="min-h-0 overflow-hidden">
              <div className="border-t border-neutral-500/15 bg-zinc-200/40 px-3 py-2.5 dark:bg-zinc-900/40">
                <RunLog meta={event.meta} />
                <div className="mt-2 font-mono text-3xs text-neutral-500">Run {event.id}</div>
              </div>
            </div>
          </DisclosurePanel>
        </>
      )}
    </Disclosure>
  )
}

export const SyncHistory = (props: {
  history: EnvironmentSyncEventType[]
  /** Opens the latest run's log; the history comes newest first */
  openLatest?: boolean
}) => {
  const { history, openLatest } = props

  if (history.length === 0)
    return <p className="py-6 text-center text-sm text-neutral-500">This sync hasn&apos;t run yet.</p>

  return (
    <ul className="max-h-[60vh] divide-y divide-neutral-500/15 overflow-y-auto rounded-lg bg-zinc-100 ring-1 ring-inset ring-neutral-500/20 dark:bg-zinc-800/60">
      {history.map((syncEvent, index) => (
        <SyncLogRow key={syncEvent.id} event={syncEvent} defaultOpen={openLatest && index === 0} />
      ))}
    </ul>
  )
}
