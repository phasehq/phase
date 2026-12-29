'use client'

import clsx from 'clsx'
import Link from 'next/link'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { FaChevronDown, FaRobot, FaSearch, FaTimesCircle } from 'react-icons/fa'
import { Button } from '@/components/common/Button'
import { relativeTimeFromDates } from '@/utils/time'
import {
  agentUseSummary,
  groupIntegrationCredentials,
  integrationMatchesSearch,
  isConnectionCredential,
  canonicalIntegrationId,
  type IntegrationCredentialSummary,
} from '@/utils/integrationCredentials'
import { AgentBadge } from '@/components/agents/AgentUI'
import { agentPath } from '@/utils/agents/routes'
import { CredentialUsage, credentialUsageSummary } from './CredentialUsage'
import { ProviderIcon } from './ProviderIcon'
import { DeleteProviderCredentialDialog } from './DeleteProviderCredentialDialog'
import { ProviderCredentialManagerDialog } from './ProviderCredentialManager'

const plural = (count: number, singular: string, pluralForm = `${singular}s`) =>
  `${count} ${count === 1 ? singular : pluralForm}`

const RelativeDate = ({ value }: { value?: string | null }) => {
  if (!value) return <span className="text-neutral-500">Not available</span>

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return <span className="text-neutral-500">Not available</span>

  return (
    <time dateTime={value} title={date.toLocaleString()} className="whitespace-nowrap">
      {relativeTimeFromDates(date)}
    </time>
  )
}

/** The Agents that use a Connection credential: each a link to the Agent, then how many more. */
const CredentialAgents = ({
  credential,
  team,
}: {
  credential: IntegrationCredentialSummary
  team?: string
}) => {
  const use = agentUseSummary(credential)
  if (!use) return null

  const said =
    use.total === 0 ? (
      <span>Not used by an Agent</span>
    ) : use.named.length === 0 ? (
      <span>Used by {plural(use.total, 'Agent')}</span>
    ) : (
      <>
        <span>Used by</span>
        {use.named.map((agent) => {
          const name = (
            <>
              <FaRobot aria-hidden="true" className="shrink-0" />
              <span className="max-w-40 truncate">{agent.name}</span>
            </>
          )
          const style =
            'inline-flex min-w-0 items-center gap-1 text-neutral-700 dark:text-neutral-300'
          return team ? (
            <Link
              key={agent.id}
              href={agentPath(team, agent.id)}
              title={`Open the Agent ${agent.name}`}
              className={clsx(style, 'hover:text-emerald-500')}
            >
              {name}
            </Link>
          ) : (
            <span key={agent.id} className={style}>
              {name}
            </span>
          )
        })}
        {use.more > 0 && (
          <span title={use.moreNames.join(', ') || undefined}>
            <span aria-hidden="true">+{use.more}</span>
            <span className="sr-only">and {plural(use.more, 'more Agent')}</span>
          </span>
        )}
      </>
    )

  return (
    <>
      <span aria-hidden="true">·</span>
      {said}
    </>
  )
}

export const IntegrationCredentialsTableSkeleton = () => (
  <div
    className="overflow-x-auto rounded-xl border border-neutral-500/20"
    aria-label="Loading integrations"
  >
    <div className="h-10 border-b border-neutral-500/20 bg-neutral-500/5" />
    <div className="min-w-[860px]">
      {[0, 1, 2].map((row) => (
        <div
          key={row}
          className="grid grid-cols-[2fr_1fr_1.25fr_1fr_1fr_96px] gap-4 border-b border-neutral-500/20 px-4 py-4 last:border-b-0"
        >
          {[0, 1, 2, 3, 4, 5].map((column) => (
            <div
              key={column}
              className={clsx(
                'h-4 animate-pulse rounded bg-neutral-500/10 motion-reduce:animate-none',
                column === 0 ? 'w-32' : 'w-16'
              )}
            />
          ))}
        </div>
      ))}
    </div>
  </div>
)

export const IntegrationCredentialsTable = ({
  credentials,
  organisationId,
  team,
  canEdit,
  canDelete,
  canEditConnections = false,
  canDeleteConnections = false,
  onChanged,
  initialProviderId,
  highlightedCredentialId,
}: {
  credentials: IntegrationCredentialSummary[]
  organisationId: string
  /** The organisation's name in the address, for links to the Agents that use a credential. */
  team?: string
  canEdit: boolean
  canDelete: boolean
  /** A Connection credential also needs the action on Agent Connections. */
  canEditConnections?: boolean
  canDeleteConnections?: boolean
  onChanged: () => void | Promise<unknown>
  initialProviderId?: string | null
  highlightedCredentialId?: string | null
}) => {
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(initialProviderId ? [canonicalIntegrationId(initialProviderId)] : [])
  )
  const handledHighlight = useRef<string | null>(null)
  const groups = useMemo(
    () =>
      groupIntegrationCredentials(credentials).filter((group) =>
        integrationMatchesSearch(group, search)
      ),
    [credentials, search]
  )

  useEffect(() => {
    if (!highlightedCredentialId) {
      handledHighlight.current = null
      return
    }
    if (handledHighlight.current === highlightedCredentialId) return

    const credential = credentials.find((candidate) => candidate.id === highlightedCredentialId)
    const groupId = credential
      ? canonicalIntegrationId(credential.provider?.id)
      : initialProviderId
        ? canonicalIntegrationId(initialProviderId)
        : null
    if (!groupId) return
    handledHighlight.current = highlightedCredentialId

    setExpanded((current) => {
      if (current.has(groupId)) return current
      return new Set(current).add(groupId)
    })
  }, [credentials, highlightedCredentialId, initialProviderId])

  useEffect(() => {
    if (!highlightedCredentialId) return

    document
      .getElementById(`integration-credential-${highlightedCredentialId}`)
      ?.scrollIntoView?.({ block: 'center' })
  }, [expanded, highlightedCredentialId])

  const toggleGroup = (groupId: string) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        {/* The same search box as the Agents and Apps lists. */}
        <div className="relative flex w-full max-w-sm items-center rounded-md bg-zinc-100 px-2 dark:bg-zinc-800">
          <FaSearch className="text-neutral-500" />
          <input
            aria-label="Search integrations"
            placeholder="Search integrations or credentials"
            className="custom w-full bg-transparent placeholder:text-neutral-500"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => setSearch('')}
            className={clsx(
              'text-neutral-500 transition-opacity',
              search ? 'opacity-100' : 'pointer-events-none opacity-0'
            )}
          >
            <FaTimesCircle />
          </button>
        </div>
        <p className="text-xs text-neutral-500" aria-live="polite">
          {plural(groups.length, 'connected integration')}
        </p>
      </div>

      {groups.length === 0 ? (
        <div className="rounded-xl border border-dashed border-neutral-500/30 px-4 py-10 text-center">
          <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
            No matching integrations
          </p>
          <p className="mt-1 text-xs text-neutral-500">
            Try another integration or credential name.
          </p>
        </div>
      ) : (
        // Relative, or its sr-only text widens the whole page on phones
        <div className="relative overflow-x-auto rounded-xl border border-neutral-500/20">
          <table className="min-w-[860px] w-full divide-y divide-neutral-500/20 text-sm">
            <caption className="sr-only">Connected third-party integrations</caption>
            <thead className="bg-neutral-500/5 text-left text-2xs uppercase tracking-wider text-neutral-500">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium">
                  Integration
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  Credentials
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  Used by
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  Created
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  Updated
                </th>
                <th scope="col" className="px-4 py-3 text-right font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-500/20">
              {groups.map((group) => {
                const isExpanded = expanded.has(group.id)
                const detailsId = `integration-${group.id}-credentials`
                return (
                  <Fragment key={group.id}>
                    <tr className="group align-middle hover:bg-neutral-500/[0.035]">
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-3">
                          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-neutral-500/10 text-lg">
                            <ProviderIcon providerId={group.id} />
                          </span>
                          <div>
                            <p className="font-semibold text-zinc-900 dark:text-zinc-100">
                              {group.name}
                            </p>
                            <p className="mt-0.5 text-2xs text-neutral-500">Third-party service</p>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-2.5">
                        <span className="font-mono font-medium text-zinc-900 dark:text-zinc-100">
                          {group.credentialCount}
                        </span>
                        <p className="mt-0.5 max-w-48 truncate text-2xs text-neutral-500">
                          {group.credentials.map((credential) => credential.name).join(', ')}
                        </p>
                      </td>
                      <td className="px-4 py-2.5">
                        <span className="whitespace-nowrap text-xs text-neutral-600 dark:text-neutral-400">
                          Used by {plural(group.usageCount, 'integration')}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-xs text-neutral-600 dark:text-neutral-400">
                        <RelativeDate value={group.createdAt} />
                      </td>
                      <td className="px-4 py-2.5 text-xs text-neutral-600 dark:text-neutral-400">
                        <RelativeDate value={group.updatedAt} />
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <Button
                          type="button"
                          variant="secondary"
                          aria-expanded={isExpanded}
                          aria-controls={detailsId}
                          onClick={() => toggleGroup(group.id)}
                        >
                          {isExpanded ? 'Hide credentials' : 'View credentials'}
                          <FaChevronDown
                            aria-hidden="true"
                            className={clsx('transition-transform', isExpanded && 'rotate-180')}
                          />
                        </Button>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr id={detailsId}>
                        <td colSpan={6} className="bg-neutral-500/[0.025] px-4 py-3">
                          <ul aria-label={`${group.name} credentials`} className="space-y-2">
                            {group.credentials.map((credential) => {
                              const forConnections = isConnectionCredential(credential)
                              const mayEdit = forConnections ? canEditConnections : canEdit
                              const mayDelete = forConnections ? canDeleteConnections : canDelete
                              return (
                                <li
                                  key={credential.id}
                                  id={`integration-credential-${credential.id}`}
                                  aria-current={
                                    credential.id === highlightedCredentialId ? 'true' : undefined
                                  }
                                  className={clsx(
                                    'grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 rounded-lg border bg-neutral-100 px-3 py-2 transition-colors dark:bg-neutral-900',
                                    credential.id === highlightedCredentialId
                                      ? 'border-emerald-500/60 bg-emerald-500/[0.055] ring-1 ring-emerald-500/30 dark:bg-emerald-500/[0.08]'
                                      : 'border-neutral-500/20'
                                  )}
                                >
                                  <div className="min-w-0">
                                    <div className="flex min-w-0 items-center gap-2">
                                      <p className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-100">
                                        {credential.name}
                                      </p>
                                      <AgentBadge tone={forConnections ? 'blue' : 'neutral'}>
                                        {forConnections ? 'Agent Connection' : 'Integration'}
                                      </AgentBadge>
                                    </div>
                                    <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs text-neutral-500">
                                      <span>{credential.provider?.name || group.name}</span>
                                      <CredentialAgents credential={credential} team={team} />
                                      {credential.usage && (
                                        <>
                                          <span aria-hidden="true">·</span>
                                          <span>{credentialUsageSummary(credential.usage)}</span>
                                        </>
                                      )}
                                    </p>
                                  </div>
                                  <p className="text-xs text-neutral-500">
                                    Updated{' '}
                                    <RelativeDate
                                      value={credential.updatedAt ?? credential.createdAt}
                                    />
                                  </p>
                                  {mayEdit ? (
                                    <ProviderCredentialManagerDialog
                                      credential={credential}
                                      onChanged={onChanged}
                                    />
                                  ) : mayDelete ? (
                                    <DeleteProviderCredentialDialog
                                      credential={credential}
                                      orgId={organisationId}
                                      onDeleted={onChanged}
                                    />
                                  ) : null}
                                  {team && credential.usage && (
                                    <div className="col-span-full empty:hidden">
                                      <CredentialUsage usage={credential.usage} team={team} />
                                    </div>
                                  )}
                                </li>
                              )
                            })}
                          </ul>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
