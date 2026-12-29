'use client'

import { EnvironmentSyncType } from '@/apollo/graphql'
import { envColor } from '@/utils/environment'
import { MutableRefObject, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { FaTimes } from 'react-icons/fa'
import { Button } from '../common/Button'
import {
  ListGroup,
  ListRow,
  ListRowDetail,
  ListRowEnv,
  ListRowFolder,
  ListRowName,
  ListRowNoCredentials,
  ListRows,
} from '../common/GroupedList'
import { lastRun, syncFolderLabel, syncsDetail, SyncTab } from './EnvSyncsMenu'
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
  shownLink,
  onOpen,
}: {
  sync: EnvironmentSyncType
  showEnv: boolean
  linked: boolean
  /** The linked sync that has been brought into view: once, not each time a search shows its row */
  shownLink: MutableRefObject<string | null>
  onOpen: () => void
}) => {
  const rowRef = useRef<HTMLLIElement>(null)

  useEffect(() => {
    if (!linked || shownLink.current === sync.id) return
    shownLink.current = sync.id
    rowRef.current?.scrollIntoView({ block: 'center' })
  }, [linked, shownLink, sync.id])

  return (
    <ListRow
      rowRef={rowRef}
      data-sync-id={sync.id}
      onOpen={onOpen}
      openLabel="Manage sync"
      dimmed={!sync.isActive}
      icon={<ProviderIcon providerId={sync.serviceInfo?.id ?? ''} />}
      title={
        <>
          <ListRowName paused={!sync.isActive}>{sync.serviceInfo?.name}</ListRowName>
          <ListRowDetail>
            <ServiceInfo sync={sync} />
          </ListRowDetail>
        </>
      }
      meta={
        <>
          {showEnv && <ListRowEnv environment={sync.environment} />}
          <ListRowFolder
            path={syncFolderLabel(sync.path)}
            title="This sync sends the secrets in this folder only"
          />
          {sync.authentication === null && <ListRowNoCredentials />}
        </>
      }
      aside={
        <>
          {sync.status && <SyncStatusIndicator status={sync.status} showLabel />}
          <span className="text-2xs leading-5 text-neutral-500">{lastRun(sync)}</span>
        </>
      }
    />
  )
}

type SyncGroup = {
  id: string
  label: string
  color?: string
  href?: string
  syncs: EnvironmentSyncType[]
}

/**
 * An app's by environment, in their order. An organisation's by app, by name, each app's in the
 * order of its environments: never by where the server has them, which changes as they run
 */
export const groupSyncs = (syncs: EnvironmentSyncType[], groupBy: 'env' | 'app'): SyncGroup[] => {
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
  const sorted = Array.from(groups.values())
  if (groupBy === 'env') return sorted.sort((a, b) => a.order - b.order)
  for (const group of sorted)
    group.syncs.sort((a, b) => (a.environment.index ?? 0) - (b.environment.index ?? 0))
  return sorted.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
}

/** An app's syncs by the environment they send from, or an org's by app, with search and filters */
export const SyncList = ({
  syncs,
  groupBy = 'env',
  linkedSyncId,
  linkedTab = 'history',
  appHref,
}: {
  syncs: EnvironmentSyncType[]
  groupBy?: 'env' | 'app'
  /** The sync a link pointed at: brought into view, open at its runs or its settings */
  linkedSyncId?: string | null
  linkedTab?: SyncTab
  /** Where an app's group header links to, when grouped by app */
  appHref?: (appId: string) => string
}) => {
  const dialogs = useRef(new Map<string, ManageSyncDialogHandle>())
  const shownLink = useRef<string | null>(null)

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
          <ListGroup
            key={group.id}
            label={group.label}
            color={group.color}
            detail={`${plural(group.syncs.length, 'sync')}${detail ? ` · ${detail}` : ''}`}
            link={
              groupBy === 'app' && appHref
                ? { label: 'App syncs', href: appHref(group.id) }
                : undefined
            }
          >
            <ListRows>
              {group.syncs.map((sync) => (
                <SyncListRow
                  key={sync.id}
                  sync={sync}
                  showEnv={groupBy === 'app'}
                  linked={sync.id === linkedSyncId}
                  shownLink={shownLink}
                  onOpen={() => dialogs.current.get(sync.id)?.openModal()}
                />
              ))}
            </ListRows>
          </ListGroup>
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
          openAt={sync.id === linkedSyncId ? linkedTab : undefined}
        />
      ))}
    </div>
  )
}
