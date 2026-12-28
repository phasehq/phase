'use client'

import { EnvironmentSyncType } from '@/apollo/graphql'
import { envColor } from '@/utils/environment'
import clsx from 'clsx'
import Link from 'next/link'
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import {
  FaArrowRight,
  FaChevronRight,
  FaCircle,
  FaExclamationTriangle,
  FaFolder,
  FaTimes,
} from 'react-icons/fa'
import { Button } from '../common/Button'
import { lastRun, syncFolderLabel, syncsDetail } from './EnvSyncsMenu'
import { ManageSyncDialog, ManageSyncDialogHandle } from './ManageSyncDialog'
import { ProviderIcon } from './ProviderIcon'
import { ServiceInfo } from './ServiceInfo'
import { SyncListToolbar } from './SyncListToolbar'
import {
  EMPTY_SYNC_FILTER,
  parseSyncSearch,
  searchableSync,
  syncFilterCount,
  syncMatches,
} from './syncSearch'
import { SyncStatusIndicator } from './SyncStatusIndicator'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** One sync, as a row that opens it */
const SyncListRow = ({
  sync,
  showEnv,
  linked,
  onOpen,
}: {
  sync: EnvironmentSyncType
  showEnv: boolean
  linked: boolean
  onOpen: () => void
}) => {
  const rowRef = useRef<HTMLLIElement>(null)

  useEffect(() => {
    if (linked) rowRef.current?.scrollIntoView({ block: 'center' })
  }, [linked])

  return (
    <li ref={rowRef} data-sync-id={sync.id}>
      <button
        type="button"
        onClick={onOpen}
        title="Manage sync"
        className={clsx(
          'group flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors focus:outline-none',
          'hover:bg-zinc-200/70 focus-visible:bg-zinc-200/70 dark:hover:bg-zinc-700/50 dark:focus-visible:bg-zinc-700/50',
          !sync.isActive && 'text-zinc-500 dark:text-zinc-400'
        )}
      >
        <span className={clsx('shrink-0 text-xl', !sync.isActive && 'opacity-60')}>
          <ProviderIcon providerId={sync.serviceInfo?.id ?? ''} />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 text-sm leading-6">
            <span className="shrink-0 font-medium text-zinc-900 dark:text-zinc-100">
              {sync.serviceInfo?.name}
            </span>
            {!sync.isActive && (
              <span className="shrink-0 rounded bg-neutral-500/20 px-1.5 text-2xs leading-4 text-neutral-500">
                Paused
              </span>
            )}
            <span aria-hidden className="hidden shrink-0 text-neutral-500 sm:inline">
              ·
            </span>
            {/* Own line on phones; a long destination fades out at the edge rather than wrapping */}
            <div className="min-w-0 basis-full overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,#000_calc(100%-1.5rem),transparent)] sm:grow sm:basis-0">
              <ServiceInfo sync={sync} />
            </div>
          </div>
          <div className="flex min-w-0 items-center gap-3 text-2xs leading-5 text-neutral-500">
            {showEnv && (
              <span className="flex min-w-0 items-center gap-1.5">
                <FaCircle
                  aria-hidden
                  className="shrink-0 text-[6px]"
                  style={{ color: envColor(sync.environment) }}
                />
                <span className="truncate">{sync.environment.name}</span>
              </span>
            )}
            <span
              className="flex shrink-0 items-center gap-1 font-mono"
              title="This sync sends the secrets in this folder only"
            >
              <FaFolder aria-hidden className="text-[9px]" />
              {syncFolderLabel(sync.path)}
            </span>
            {sync.authentication === null && (
              <span className="flex shrink-0 items-center gap-1 text-amber-600 dark:text-amber-500">
                <FaExclamationTriangle aria-hidden className="text-[9px]" />
                No credentials
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-col items-end text-zinc-900 dark:text-zinc-100">
          {sync.status && <SyncStatusIndicator status={sync.status} showLabel />}
          <span className="text-2xs leading-5 text-neutral-500">{lastRun(sync)}</span>
        </div>
        <FaChevronRight
          aria-hidden
          className="shrink-0 text-[10px] text-neutral-400 transition-colors group-hover:text-zinc-700 dark:text-neutral-600 dark:group-hover:text-zinc-300"
        />
      </button>
    </li>
  )
}

type SyncGroup = {
  id: string
  label: string
  color?: string
  href?: string
  syncs: EnvironmentSyncType[]
}

const groupSyncs = (syncs: EnvironmentSyncType[], groupBy: 'env' | 'app'): SyncGroup[] => {
  const groups = new Map<string, SyncGroup & { order: number }>()
  syncs.forEach((sync, position) => {
    const { environment: env } = sync
    const id = groupBy === 'env' ? env.id : env.app.id
    const group = groups.get(id) ?? {
      id,
      label: groupBy === 'env' ? env.name : env.app.name,
      color: groupBy === 'env' ? envColor(env) : undefined,
      order: groupBy === 'env' ? env.index ?? position : position,
      syncs: [],
    }
    group.syncs.push(sync)
    groups.set(id, group)
  })
  return Array.from(groups.values()).sort((a, b) => a.order - b.order)
}

/** An app's syncs by the environment they send from, or an org's by app, with search and filters */
export const SyncList = ({
  syncs,
  groupBy = 'env',
  linkedSyncId,
  appHref,
}: {
  syncs: EnvironmentSyncType[]
  groupBy?: 'env' | 'app'
  /** The sync a link pointed at: brought into view, open at its runs */
  linkedSyncId?: string | null
  /** Where an app's group header links to, when grouped by app */
  appHref?: (appId: string) => string
}) => {
  const dialogs = useRef(new Map<string, ManageSyncDialogHandle>())

  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState(EMPTY_SYNC_FILTER)
  const query = useDeferredValue(search)

  const items = useMemo(
    () => syncs.map((sync) => searchableSync(sync, { searchApps: groupBy === 'app' })),
    [syncs, groupBy]
  )
  const shownSyncs = useMemo(() => {
    const parsed = parseSyncSearch(query)
    return items.filter((item) => syncMatches(item, parsed, filter)).map(({ sync }) => sync)
  }, [items, query, filter])

  const narrowed = search !== '' || syncFilterCount(filter) > 0
  const clear = () => {
    setSearch('')
    setFilter(EMPTY_SYNC_FILTER)
  }

  return (
    <div className="space-y-4">
      {(syncs.length > 1 || narrowed) && (
        <SyncListToolbar
          items={items}
          shown={shownSyncs.length}
          search={search}
          setSearch={setSearch}
          filter={filter}
          setFilter={setFilter}
        />
      )}
      {narrowed && shownSyncs.length === 0 && (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-neutral-500/30 px-4 py-10 text-center">
          <div>
            <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
              No matching syncs
            </p>
            <p className="text-xs text-neutral-500">Try another search, or fewer filters.</p>
          </div>
          <Button type="button" variant="secondary" icon={FaTimes} onClick={clear}>
            Show all syncs
          </Button>
        </div>
      )}
      {groupSyncs(shownSyncs, groupBy).map((group) => {
        const detail = syncsDetail(group.syncs)
        return (
          <section
            key={group.id}
            className="overflow-hidden rounded-lg bg-zinc-100 ring-1 ring-inset ring-neutral-500/30 dark:bg-zinc-800"
          >
            <header className="flex items-center gap-2 border-b border-neutral-500/20 bg-zinc-200/70 px-4 py-1.5 text-xs dark:bg-zinc-900/50">
              {group.color && (
                <FaCircle
                  aria-hidden
                  className="shrink-0 text-[7px]"
                  style={{ color: group.color }}
                />
              )}
              <h3 className="min-w-0 truncate font-semibold text-zinc-800 dark:text-zinc-200">
                {group.label}
              </h3>
              <span className="shrink-0 text-neutral-500">
                {plural(group.syncs.length, 'sync')}
                {detail && ` · ${detail}`}
              </span>
              {groupBy === 'app' && appHref && (
                <Link
                  href={appHref(group.id)}
                  className="ml-auto flex shrink-0 items-center gap-1 text-2xs text-emerald-600 hover:underline dark:text-emerald-400"
                >
                  App syncs <FaArrowRight aria-hidden className="text-[9px]" />
                </Link>
              )}
            </header>
            <ul className="divide-y divide-neutral-500/15">
              {group.syncs.map((sync) => (
                <SyncListRow
                  key={sync.id}
                  sync={sync}
                  showEnv={groupBy === 'app'}
                  linked={sync.id === linkedSyncId}
                  onOpen={() => dialogs.current.get(sync.id)?.openModal()}
                />
              ))}
            </ul>
          </section>
        )
      })}
      {/* Of every sync and outside the groups, so one that moves to another environment, or stops */}
      {/* matching the filters, keeps its dialog open */}
      {syncs.map((sync) => (
        <ManageSyncDialog
          key={sync.id}
          ref={(dialog) => {
            if (dialog) dialogs.current.set(sync.id, dialog)
            else dialogs.current.delete(sync.id)
          }}
          sync={sync}
          openAtHistory={sync.id === linkedSyncId}
        />
      ))}
    </div>
  )
}
