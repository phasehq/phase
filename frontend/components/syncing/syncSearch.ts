import { ApiEnvironmentSyncStatusChoices, EnvironmentSyncType } from '@/apollo/graphql'
import { ownValue } from '@/utils/agents/ownValue'
import { isFailing, isRunning, syncFolderLabel } from './EnvSyncsMenu'
import { syncDestination } from './ServiceInfo'

/** What a sync list filters by, in the order its menu shows them */
export const SYNC_FACETS = ['status', 'service', 'app', 'env', 'folder'] as const
export type SyncFacet = (typeof SYNC_FACETS)[number]

/** The values chosen for each: any of a facet's values will do, but every facet must match */
export type SyncFilter = Record<SyncFacet, string[]>

export const EMPTY_SYNC_FILTER: SyncFilter = {
  status: [],
  service: [],
  app: [],
  env: [],
  folder: [],
}

export const syncFilterCount = (filter: SyncFilter) =>
  SYNC_FACETS.reduce((count, facet) => count + filter[facet].length, 0)

/** Worst first, each with the words that search for it */
const STATUSES = {
  failing: { label: 'Failing', words: ['failing', 'failed', 'timed out'] },
  credentials: { label: 'No credentials', words: ['no credentials', 'no-credentials'] },
  syncing: { label: 'Syncing', words: ['syncing', 'running', 'queued'] },
  paused: { label: 'Paused', words: ['paused'] },
  skipped: { label: 'Skipped', words: ['skipped', 'cancelled'] },
  synced: { label: 'Synced', words: ['synced'] },
}
export type SyncStatusFilter = keyof typeof STATUSES
const STATUS_ORDER = Object.keys(STATUSES) as SyncStatusFilter[]

const statusesOf = (sync: EnvironmentSyncType): SyncStatusFilter[] => {
  const statuses: SyncStatusFilter[] = []
  if (!sync.isActive) statuses.push('paused')
  else if (isFailing(sync)) statuses.push('failing')
  else if (isRunning(sync)) statuses.push('syncing')
  else if (sync.status === ApiEnvironmentSyncStatusChoices.Cancelled) statuses.push('skipped')
  else if (sync.status === ApiEnvironmentSyncStatusChoices.Completed) statuses.push('synced')
  if (sync.authentication === null) statuses.push('credentials')
  return statuses
}

/** A sync with what it's searched and filtered by, worked out once per list */
export type SearchableSync = {
  sync: EnvironmentSyncType
  facets: Record<SyncFacet, { value: string; label: string }[]>
  words: string[]
  credential: string
  /** Lowercase, as everything free text looks through */
  text: string[]
}

export const searchableSync = (
  sync: EnvironmentSyncType,
  { searchApps }: { searchApps: boolean }
): SearchableSync => {
  const { environment: env, serviceInfo: service, authentication } = sync
  const statuses = statusesOf(sync)
  const folder = syncFolderLabel(sync.path)
  const destination = syncDestination(sync)
  const words = statuses.flatMap((status) => STATUSES[status].words)

  return {
    sync,
    facets: {
      status: statuses.map((status) => ({ value: status, label: STATUSES[status].label })),
      service: [{ value: service?.id ?? '', label: service?.name ?? '' }],
      app: [{ value: env.app.id, label: env.app.name }],
      // By name, so an org's Production is one choice rather than one per app
      env: [{ value: env.name.toLowerCase(), label: env.name }],
      folder: [{ value: folder, label: folder }],
    },
    words,
    credential: (authentication?.name ?? '').toLowerCase(),
    text: [
      service?.name,
      destination.name,
      destination.detail,
      destination.metadata,
      // Would match every sync in a list of one app's
      searchApps && env.app.name,
      env.name,
      folder,
      authentication?.name,
      // Not "synced" or "syncing", which most syncs would match while typing a name
      ...words.filter((word) => !word.startsWith('sync')),
    ]
      .filter((text): text is string => Boolean(text))
      .map((text) => text.toLowerCase()),
  }
}

type Qualifier = SyncFacet | 'credential'

const QUALIFIERS: Record<string, Qualifier> = {
  is: 'status',
  status: 'status',
  service: 'service',
  provider: 'service',
  app: 'app',
  env: 'env',
  environment: 'env',
  folder: 'folder',
  path: 'folder',
  credential: 'credential',
  credentials: 'credential',
}

export type SyncSearch = { text: string[]; qualifiers: [Qualifier, string[]][] }

/**
 * The words of a search, all of which must match, and its qualifiers, e.g. `is:failing` or
 * `env:"US prod"`. Repeating one matches either value, as choosing both in the menu does.
 */
/** Without its quotes, closed or not: one still being typed runs to the end of what's there */
const unquote = (value: string) => value.replace(/^(["'])([\s\S]*?)\1?$/, '$2')

export const parseSyncSearch = (query: string): SyncSearch => {
  const text: string[] = []
  const qualifiers = new Map<Qualifier, string[]>()

  for (const token of query.match(/(\w+:)?("[^"]*("|$)|'[^']*('|$)|\S+)|\w+:/g) ?? []) {
    const [, key, rest] = token.match(/^([a-zA-Z]+):([\s\S]*)$/) ?? []
    // Its own names only: `constructor:` would find what every object inherits
    const qualifier = key ? ownValue(QUALIFIERS, key.toLowerCase()) : undefined
    const value = unquote(qualifier ? rest : token)
      .trim()
      .toLowerCase()
    // Still being typed
    if (!value) continue
    if (qualifier) qualifiers.set(qualifier, [...(qualifiers.get(qualifier) ?? []), value])
    else text.push(value)
  }
  return { text, qualifiers: Array.from(qualifiers) }
}

const matchesQualifier = (item: SearchableSync, qualifier: Qualifier, value: string) => {
  if (qualifier === 'status') return item.words.some((word) => word.startsWith(value))
  if (qualifier === 'credential') return item.credential.includes(value)
  // Every folder contains a slash, so on its own it means the root
  if (qualifier === 'folder' && value === '/') return item.facets.folder[0].value === '/'
  return item.facets[qualifier].some(({ label }) => label.toLowerCase().includes(value))
}

export const syncMatches = (item: SearchableSync, search: SyncSearch, filter: SyncFilter) =>
  search.text.every((word) => item.text.some((text) => text.includes(word))) &&
  search.qualifiers.every(([qualifier, values]) =>
    values.some((value) => matchesQualifier(item, qualifier, value))
  ) &&
  SYNC_FACETS.every(
    (facet) =>
      filter[facet].length === 0 ||
      item.facets[facet].some(({ value }) => filter[facet].includes(value))
  )

export type SyncFacetOption = {
  value: string
  label: string
  count: number
  /** One with this value, for its icon or colour */
  sync: EnvironmentSyncType
}

/** The values to choose from for a facet, and how many syncs have each */
export const syncFacetOptions = (items: SearchableSync[], facet: SyncFacet): SyncFacetOption[] => {
  const options = new Map<string, SyncFacetOption>()
  for (const { sync, facets } of items)
    for (const { value, label } of facets[facet]) {
      const option = options.get(value)
      if (option) option.count += 1
      else options.set(value, { value, label, count: 1, sync })
    }
  return Array.from(options.values()).sort((a, b) =>
    facet === 'status'
      ? STATUS_ORDER.indexOf(a.value as SyncStatusFilter) -
        STATUS_ORDER.indexOf(b.value as SyncStatusFilter)
      : (facet === 'env' && (a.sync.environment.index ?? 0) - (b.sync.environment.index ?? 0)) ||
        a.label.localeCompare(b.label)
  )
}
