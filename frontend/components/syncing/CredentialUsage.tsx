import { CredentialUsageType, CredentialUseType, EnvironmentSyncType } from '@/apollo/graphql'
import { appSecretsUrl } from '@/utils/appLinks'
import { plural } from '@/utils/copy'
import { envColor } from '@/utils/environment'
import Link from 'next/link'
import { useState } from 'react'
import { FaArrowRight, FaChevronDown, FaChevronUp } from 'react-icons/fa'
import { FaArrowsRotate, FaBolt } from 'react-icons/fa6'
import { Button } from '../common/Button'
import { syncHref } from './EnvSyncsMenu'
import { ProviderIcon } from './ProviderIcon'
import { syncDestination } from './ServiceInfo'

const KINDS: Record<string, string> = {
  sync: 'sync',
  dynamic_secret: 'dynamic secret',
  rotating_secret: 'rotating secret',
  log_stream: 'log stream',
}

/** More than this are behind a button */
const SHOWN = 3

/** Where to see and manage it */
export const credentialUseHref = (
  team: string,
  { id, kind, path, environment }: CredentialUseType
) => {
  const org = encodeURIComponent(team)
  if (!environment) return `/${org}/integrations/log-streams`
  if (kind === 'sync') return syncHref(`/${org}/apps/${environment.app.id}/syncing`, id, 'settings')
  return appSecretsUrl(team, environment.app.id, { envId: environment.id, path, secretId: id })
}

/** E.g. "Used by 2 syncs, 1 rotating secret and 1 more you can't access" */
export const credentialUsageSummary = ({ items, hiddenCount }: CredentialUsageType) => {
  const counts = Object.entries(KINDS)
    .map(([kind, label]) => [items.filter((item) => item.kind === kind).length, label] as const)
    .filter(([count]) => count > 0)
    .map(([count, label]) => plural(count, label))
  if (counts.length === 0)
    return hiddenCount > 0
      ? `Used in ${plural(hiddenCount, 'place')} you can't access`
      : 'Not in use'
  const hidden = hiddenCount > 0 ? ` and ${hiddenCount} more you can't access` : ''
  return `Used by ${counts.join(', ')}${hidden}`
}

const UseIcon = ({ use }: { use: CredentialUseType }) => {
  if (use.kind === 'dynamic_secret') return <FaBolt className="text-emerald-500" />
  if (use.kind === 'rotating_secret') return <FaArrowsRotate className="text-emerald-500" />
  return <ProviderIcon providerId={use.service} />
}

const CredentialUse = ({ use, team }: { use: CredentialUseType; team: string }) => {
  const { environment } = use
  // A sync has no name of its own, so it goes by where it sends to
  const destination =
    use.kind === 'sync'
      ? syncDestination({
          serviceInfo: { id: use.service },
          options: use.options,
        } as EnvironmentSyncType)
      : null
  const label = destination
    ? [destination.name, destination.detail && `(${destination.detail})`].filter(Boolean).join(' ')
    : use.name

  return (
    <li>
      <Link
        href={credentialUseHref(team, use)}
        className="group flex items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-neutral-500/10 focus:outline-none focus-visible:bg-neutral-500/10"
      >
        <span aria-hidden className="flex w-4 shrink-0 justify-center text-sm">
          <UseIcon use={use} />
        </span>
        <span className="min-w-0 truncate font-medium text-zinc-900 dark:text-zinc-100">
          {label}
        </span>
        <span className="shrink-0 text-2xs text-neutral-500">
          {destination ? `${use.name} sync` : KINDS[use.kind]}
        </span>
        {environment && (
          <span className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5 pl-3 text-2xs text-neutral-500">
            {environment.app.name}
            <span aria-hidden>/</span>
            <span
              aria-hidden
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: envColor(environment) }}
            />
            {environment.name}
            {use.path && use.path !== '/' && (
              <span className="max-w-40 truncate font-mono">{use.path}</span>
            )}
          </span>
        )}
        <FaArrowRight
          aria-hidden
          className={
            'shrink-0 text-[9px] text-neutral-400 transition-colors group-hover:text-emerald-500' +
            (environment ? '' : ' ml-auto')
          }
        />
      </Link>
    </li>
  )
}

/** Each sync, dynamic secret, rotating secret and log stream that uses a credential, as links */
export const CredentialUsage = ({ usage, team }: { usage: CredentialUsageType; team: string }) => {
  const [showAll, setShowAll] = useState(false)
  const { items } = usage
  if (items.length === 0) return null

  // Never a button that would show just one more
  const collapsible = items.length > SHOWN + 1
  const shown = collapsible && !showAll ? items.slice(0, SHOWN) : items

  return (
    <div className="border-t border-neutral-500/15 pt-2">
      <ul aria-label="Used by" className="-mx-1">
        {shown.map((use) => (
          <CredentialUse key={`${use.kind}-${use.id}`} use={use} team={team} />
        ))}
      </ul>
      {collapsible && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          icon={showAll ? FaChevronUp : FaChevronDown}
          aria-expanded={showAll}
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? 'Show fewer' : `Show ${items.length - SHOWN} more`}
        </Button>
      )}
    </div>
  )
}
