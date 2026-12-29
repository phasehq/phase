import { FilterHeading, FilterPopover, FilterRow } from '@/components/common/FilterPopover'
import { envColor } from '@/utils/environment'
import { plural } from '@/utils/copy'
import clsx from 'clsx'
import { Fragment } from 'react'
import { FaCube, FaFolder, FaSearch, FaTimesCircle } from 'react-icons/fa'
import { ProviderIcon } from './ProviderIcon'
import {
  EMPTY_SYNC_FILTER,
  SearchableSync,
  SYNC_FACETS,
  SyncFacet,
  syncFacetOptions,
  SyncFacetOption,
  SyncFilter,
  syncFilterCount,
  SyncStatusFilter,
} from './syncSearch'

const HEADINGS: Record<SyncFacet, { label: string; hint: string }> = {
  status: { label: 'Status', hint: 'is:' },
  service: { label: 'Service', hint: 'service:' },
  app: { label: 'App', hint: 'app:' },
  env: { label: 'Environment', hint: 'env:' },
  folder: { label: 'Folder', hint: 'folder:' },
}

const STATUS_COLORS: Record<SyncStatusFilter, string> = {
  failing: 'bg-red-500',
  credentials: 'bg-amber-500',
  syncing: 'bg-sky-500',
  paused: 'bg-neutral-500',
  skipped: 'bg-neutral-500',
  synced: 'bg-emerald-500',
}

const OptionIcon = ({ facet, option }: { facet: SyncFacet; option: SyncFacetOption }) => {
  if (facet === 'service') return <ProviderIcon providerId={option.value} />
  if (facet === 'app') return <FaCube className="shrink-0 text-[10px]" />
  if (facet === 'folder') return <FaFolder className="shrink-0 text-[10px]" />
  return (
    <span
      className={clsx(
        'size-2 shrink-0 rounded-full',
        facet === 'status' && STATUS_COLORS[option.value as SyncStatusFilter]
      )}
      style={facet === 'env' ? { backgroundColor: envColor(option.sync.environment) } : undefined}
    />
  )
}

/** A list of syncs' search and filters, and how many they leave */
export const SyncListToolbar = (props: {
  items: SearchableSync[]
  shown: number
  search: string
  setSearch: (search: string) => void
  filter: SyncFilter
  setFilter: (filter: SyncFilter) => void
}) => {
  const { items, shown, search, setSearch, filter, setFilter } = props

  // One value for every sync can't narrow the list
  const sections = SYNC_FACETS.map((facet) => ({ facet, options: syncFacetOptions(items, facet) }))
    .map(({ facet, options }) => ({
      facet,
      options:
        options.some(({ count }) => count < items.length) || filter[facet].length > 0
          ? options
          : [],
    }))
    .filter(({ options }) => options.length > 0)

  const toggle = (facet: SyncFacet, value: string) =>
    setFilter({
      ...filter,
      [facet]: filter[facet].includes(value)
        ? filter[facet].filter((chosen) => chosen !== value)
        : [...filter[facet], value],
    })

  return (
    <div className="flex items-center gap-2">
      <div className="relative flex min-w-0 flex-1 items-center rounded-md bg-zinc-100 px-2 dark:bg-zinc-800 sm:max-w-sm">
        <FaSearch aria-hidden className="shrink-0 text-xs text-neutral-500" />
        <input
          aria-label="Search syncs"
          placeholder="Search syncs"
          title={'Search by any field, or by one, e.g. env:production or is:failing'}
          className="custom w-full min-w-0 bg-transparent py-1 text-xs placeholder:text-neutral-500"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          spellCheck={false}
          autoComplete="off"
        />
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => setSearch('')}
          className={clsx(
            'shrink-0 text-xs text-neutral-500 transition-opacity hover:text-zinc-900 dark:hover:text-zinc-100',
            search ? 'opacity-100' : 'pointer-events-none opacity-0'
          )}
          tabIndex={search ? undefined : -1}
        >
          <FaTimesCircle />
        </button>
      </div>

      {sections.length > 0 && (
        <FilterPopover
          count={syncFilterCount(filter)}
          onClear={() => setFilter(EMPTY_SYNC_FILTER)}
          width="w-60"
        >
          {sections.map(({ facet, options }, index) => (
            <Fragment key={facet}>
              <FilterHeading {...HEADINGS[facet]} divider={index > 0} />
              {options.map((option) => (
                <FilterRow
                  key={option.value}
                  active={filter[facet].includes(option.value)}
                  onToggle={() => toggle(facet, option.value)}
                  icon={<OptionIcon facet={facet} option={option} />}
                  label={
                    <span className="flex gap-1.5">
                      <span className={clsx('truncate', facet === 'folder' && 'font-mono')}>
                        {option.label}
                      </span>
                      <span className="shrink-0 font-normal tabular-nums text-neutral-500">
                        {option.count}
                      </span>
                    </span>
                  }
                />
              ))}
            </Fragment>
          ))}
        </FilterPopover>
      )}

      <p aria-live="polite" className="ml-auto shrink-0 text-2xs text-neutral-500">
        {shown < items.length && `${shown} of ${plural(items.length, 'sync')}`}
      </p>
    </div>
  )
}
