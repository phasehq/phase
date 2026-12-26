'use client'

import { FormEvent, useEffect, useId, useRef, useState } from 'react'
import { useApolloClient, useMutation, useQuery } from '@apollo/client'
import clsx from 'clsx'
import Link from 'next/link'
import {
  FaArrowRight,
  FaCheck,
  FaChevronDown,
  FaChevronRight,
  FaCog,
  FaKey,
  FaLayerGroup,
  FaRegEye,
  FaTimes,
  FaTrashAlt,
} from 'react-icons/fa'
import { toast } from 'react-toastify'
import GenericDialog from '@/components/common/GenericDialog'
import { Alert } from '@/components/common/Alert'
import { Button } from '@/components/common/Button'
import Spinner from '@/components/common/Spinner'
import { AccessEndsField } from '@/components/agents/AgentAccessControls'
import { agentServiceMeta } from '@/components/agents/AgentBrandIcons'
import { ConfirmAgentAction, GrantWorkflowDialog } from '@/components/agents/AgentDialogs'
import { normalizeAgentEnum } from '@/components/agents/AgentEnums'
import { AgentBadge, humanizeAgentValue } from '@/components/agents/AgentUI'
import { AppEnvironments, WithheldApp } from '@/components/agents/WithheldAsset'
import {
  GrantAgentWorkflowOp,
  RemoveAgentWorkflowGrantAllowOp,
  RevokeAgentWorkflowGrantOp,
} from '@/graphql/mutations/agents/manageAgents.gql'
import { GetAgentDetail } from '@/graphql/queries/agents/getAgentDetail.gql'
import { isCustomConnection } from '@/utils/agents/httpDefinition'
import {
  UNTIL_REVOKED,
  accessEndsValue,
  describeAccessEnd,
  describeExpiry,
  toLocalInputValue,
  type AccessEnds,
} from '@/utils/agents/accessDuration'
import {
  describeTarget,
  readTemporaryAllows,
  type TemporaryAllow,
} from '@/utils/agents/accessPolicy'
import {
  WRITE_CLASSES,
  describeClasses,
  formatAccessTime,
  isAppConnection,
  type AppAccessAgent,
  type AppRef,
  type EnvironmentRef,
} from '@/utils/agents/appAccess'

/**
 * What a grant's temporary allows on an app Connection give, in one phrase:
 * "Write access until 1 Dec 2026, 14:00" when they end together, '' otherwise.
 */
export const appAllowsLabel = (allows: TemporaryAllow[]): string => {
  const ends = new Set(allows.map((allow) => allow.expiresAt))
  if (allows.length === 0 || ends.size !== 1) return ''
  const classes = allows.flatMap((allow) => (allow.class ? [allow.class] : []))
  const write =
    classes.length === WRITE_CLASSES.length && WRITE_CLASSES.every((name) => classes.includes(name))
  return `${write ? 'Write' : describeClasses(classes)} access until ${formatAccessTime(
    allows[0].expiresAt
  )}`
}

/** "Ends in 3 hours", with the exact time on hover; nothing for access that does not end. */
export function GrantExpiryText({ expiresAt }: { expiresAt?: string | null }) {
  if (!expiresAt) return null
  const date = new Date(expiresAt)
  if (Number.isNaN(date.valueOf())) return null
  return (
    <time
      dateTime={date.toISOString()}
      title={date.toLocaleString()}
      className="text-2xs font-medium text-neutral-500"
    >
      {describeExpiry(expiresAt)}
    </time>
  )
}

/** A grant as the Workflow screen and the canvas manage it. */
export type ManagedGrant = {
  id: string
  expiresAt?: string | null
  temporaryAllows?: unknown
  /** App Connections only, as far as the viewer may see them. */
  app?: { id: string; name: string } | null
  environments?: Array<{ id: string; name: string }> | null
  appRestricted?: boolean | null
  hiddenEnvironmentCount?: number | null
  connection: {
    id: string
    name: string
    serviceType: string
    state: string
    authentication?: { name: string; provider?: { name: string } | null } | null
  }
}

/**
 * Why the viewer cannot change when a grant ends, or '' when they can. Checked as granting
 * is: the Connection is active, and the member can reach what it lends.
 */
export const grantExpiryBlocker = (
  grant: ManagedGrant,
  {
    canUpdateWorkflow,
    canReadCredentials,
  }: { canUpdateWorkflow: boolean; canReadCredentials: boolean }
): string => {
  if (!canUpdateWorkflow) return 'Changing when access ends needs permission to update Workflows.'
  if (normalizeAgentEnum(grant.connection.state) !== 'ACTIVE')
    return 'This Connection is not active, so when its access ends cannot be changed.'
  if (isAppConnection(grant.connection.serviceType))
    return grant.appRestricted || grant.hiddenEnvironmentCount
      ? 'This Connection covers an app or environments you cannot access, so you cannot change when its access ends.'
      : ''
  if (isCustomConnection(grant.connection.serviceType) || canReadCredentials) return ''
  return 'Changing when access ends needs permission to read Integration Credentials.'
}

/** "2 temporary allows", or what they give on an app Connection; '' when there are none. */
export const grantAllowsNote = (grant: ManagedGrant): string => {
  const allows = readTemporaryAllows(grant.temporaryAllows)
  if (allows.length === 0) return ''
  return (
    (isAppConnection(grant.connection.serviceType) ? appAllowsLabel(allows) : '') ||
    `${allows.length} temporary allow${allows.length === 1 ? '' : 's'}`
  )
}

/** What a grant lends: the credential behind its Connection, or an app and its environments. */
export function GrantTarget({ grant }: { grant: ManagedGrant }) {
  const credential = grant.connection.authentication
  if (isAppConnection(grant.connection.serviceType))
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-neutral-500">
        <FaLayerGroup aria-hidden="true" className="shrink-0" />
        <span className="truncate">
          {grant.appRestricted ? (
            <WithheldApp />
          ) : grant.app ? (
            <span>
              {grant.app.name} ·{' '}
              <AppEnvironments
                environments={grant.environments ?? []}
                hiddenEnvironmentCount={grant.hiddenEnvironmentCount}
              />
            </span>
          ) : (
            'App deleted'
          )}
        </span>
      </span>
    )
  return (
    <span
      className="flex min-w-0 items-center gap-1.5 text-neutral-500"
      title="Integration credentials"
    >
      <FaKey aria-hidden="true" className="shrink-0" />
      <span className="truncate">
        {credential?.name ||
          (isCustomConnection(grant.connection.serviceType)
            ? 'Sealed secret'
            : 'Credentials needed')}
        {credential?.provider?.name && ` · ${credential.provider.name}`}
      </span>
    </span>
  )
}

/**
 * Temporary allows in force on a grant. They come from approved requests, so
 * they cannot be edited; with `onRemove` each can be ended early.
 */
function TemporaryAllowList({
  allows,
  onRemove,
  app = false,
}: {
  allows: TemporaryAllow[]
  onRemove?: (allow: TemporaryAllow) => Promise<void>
  /** On an app Connection each allow is one kind of secrets call. */
  app?: boolean
}) {
  if (allows.length === 0) return null
  const describe = (allow: TemporaryAllow) =>
    app && allow.class ? `${describeClasses([allow.class])} secrets` : describeTarget(allow)
  return (
    <section aria-label="Temporary allows" className="space-y-1.5">
      <p className="text-xs text-neutral-500">
        Approved from Change Requests for this Workflow only. They let a call through that an Ask
        rule would refuse, until they end. They never override a Block.
      </p>
      <ul className="divide-y divide-neutral-500/10 rounded-lg border border-neutral-500/20">
        {allows.map((allow) => (
          <li
            key={allow.id}
            className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs"
          >
            {app ? (
              <span className="min-w-0 break-all font-medium">{describe(allow)}</span>
            ) : (
              <code className="min-w-0 break-all">{describe(allow)}</code>
            )}
            <time
              dateTime={allow.expiresAt}
              title={new Date(allow.expiresAt).toLocaleString()}
              className="shrink-0 text-neutral-500"
            >
              {describeExpiry(allow.expiresAt).replace('Ends', 'ends')}
            </time>
            {onRemove && (
              <ConfirmAgentAction
                title="Remove temporary allow"
                description={`${describe(allow)} will be refused again by the access rules straight away. The Agent can file another Change Request for it.`}
                actionLabel="Remove"
                triggerVariant="danger"
                triggerProps={{
                  icon: FaTrashAlt,
                  'aria-label': `Remove temporary allow for ${describe(allow)}`,
                  title: 'Remove temporary allow',
                }}
                onConfirm={() => onRemove(allow)}
              />
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

type DialogHandle = { openModal: () => void; closeModal: () => void }

const sectionHeading = 'text-xs font-semibold uppercase tracking-wider text-neutral-500'

const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * Everything a member does to one grant, in one place: change when it ends, end a
 * temporary allow early, or revoke it. What the viewer may not do is shown, not offered.
 */
export function GrantManager({
  workflow,
  grant,
  canUpdate,
  expiryBlocker,
  onDone,
  onClose,
}: {
  workflow: { id: string; name: string }
  grant: ManagedGrant
  /** Revoking, and ending a temporary allow early, need permission to update the Workflow. */
  canUpdate: boolean
  /** Why the viewer cannot change when access ends; '' when they can. */
  expiryBlocker: string
  /** After any change, for a screen that does not read GetAgentDetail. */
  onDone?: () => void
  onClose: () => void
}) {
  const id = useId()
  const client = useApolloClient()
  const startingPoint = (): AccessEnds =>
    grant.expiresAt && !Number.isNaN(Date.parse(grant.expiresAt))
      ? { choice: 'custom', custom: toLocalInputValue(new Date(grant.expiresAt)) }
      : UNTIL_REVOKED
  const [ends, setEnds] = useState<AccessEnds>(startingPoint)
  const [failure, setFailure] = useState('')
  const [confirmingRevoke, setConfirmingRevoke] = useState(false)
  const [save, { loading: saving }] = useMutation(GrantAgentWorkflowOp)
  const [revokeGrant, { loading: revoking }] = useMutation(RevokeAgentWorkflowGrantOp)
  const [removeAllow] = useMutation(RemoveAgentWorkflowGrantAllowOp)
  const { expiresAt, problem } = accessEndsValue(ends)
  const unchanged =
    (expiresAt === null && !grant.expiresAt) ||
    (ends.choice === 'custom' && ends.custom === (startingPoint().custom ?? ''))
  const service = agentServiceMeta(grant.connection.serviceType)
  const app = isAppConnection(grant.connection.serviceType)
  const allows = readTemporaryAllows(grant.temporaryAllows)
  const refetch = { refetchQueries: ['GetAgentDetail'], awaitRefetchQueries: true }

  const saveEnd = async (event: FormEvent) => {
    event.preventDefault()
    setFailure('')
    const fresh = accessEndsValue(ends)
    if (fresh.problem) {
      // A custom time that passed while the dialog was open: drawn again, the field says
      // why and Save greys out.
      setEnds({ ...ends })
      return
    }
    try {
      await save({
        // An explicit null removes the expiry; leaving the argument out would keep it.
        variables: {
          workflowId: workflow.id,
          connectionId: grant.connection.id,
          // Refused, rather than granted again, once this grant is no longer in force.
          grantId: grant.id,
          expiresAt: fresh.expiresAt,
        },
        ...refetch,
      })
      toast.success(fresh.expiresAt ? 'Access end updated' : 'Access now lasts until revoked')
      onDone?.()
      onClose()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Could not change when access ends')
      client.refetchQueries({ include: ['GetAgentDetail'] }).catch(() => undefined)
    }
  }

  const revoke = async () => {
    setFailure('')
    try {
      await revokeGrant({ variables: { grantId: grant.id }, ...refetch })
      toast.success('Access revoked')
      onDone?.()
      onClose()
    } catch (error) {
      setConfirmingRevoke(false)
      setFailure(error instanceof Error ? error.message : 'Could not revoke this access')
      client.refetchQueries({ include: ['GetAgentDetail'] }).catch(() => undefined)
    }
  }

  const endAllow = async (allow: TemporaryAllow) => {
    await removeAllow({ variables: { grantId: grant.id, allowId: allow.id }, ...refetch })
    toast.success('Temporary allow removed')
    onDone?.()
  }

  return (
    <div className="space-y-5 pt-4">
      <div className="flex items-center justify-between gap-3 rounded-lg border border-neutral-500/20 px-3 py-2">
        <div className="min-w-0 space-y-0.5">
          <p className="flex min-w-0 items-center gap-2 text-sm font-medium">
            <service.Icon
              aria-hidden="true"
              className={clsx('size-4 shrink-0', service.iconClass)}
            />
            <span className="truncate">{grant.connection.name}</span>
          </p>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-neutral-500">
            <span className="truncate">{workflow.name} Workflow</span>
            <GrantTarget grant={grant} />
          </div>
        </div>
        <AgentBadge
          tone={normalizeAgentEnum(grant.connection.state) === 'ACTIVE' ? 'green' : 'amber'}
        >
          {humanizeAgentValue(grant.connection.state)}
        </AgentBadge>
      </div>

      {expiryBlocker ? (
        <section aria-label="Access ends" className="space-y-1">
          <h4 className={sectionHeading}>Access ends</h4>
          <p className="text-sm">
            {grant.expiresAt
              ? capitalised(describeAccessEnd(grant.expiresAt))
              : 'When a member revokes it'}
          </p>
          <p className="text-xs text-neutral-500">{expiryBlocker}</p>
        </section>
      ) : (
        <form onSubmit={saveEnd} aria-label="Access ends" className="space-y-2">
          <h4 className={sectionHeading}>Access ends</h4>
          <AccessEndsField id={`${id}-ends`} value={ends} onChange={setEnds} hideLabel />
          <div className="flex justify-end">
            <Button
              type="submit"
              icon={FaCheck}
              isLoading={saving}
              disabled={!!problem || unchanged}
              title={problem || (unchanged ? 'Nothing has changed.' : undefined)}
            >
              Save
            </Button>
          </div>
        </form>
      )}

      {allows.length > 0 && (
        <div className="space-y-2">
          <h4 className={sectionHeading}>Temporary allows</h4>
          <TemporaryAllowList
            allows={allows}
            onRemove={canUpdate ? endAllow : undefined}
            app={app}
          />
        </div>
      )}

      {failure && (
        <div role="alert">
          <Alert variant="danger" icon size="sm">
            <span className="text-xs">{failure}</span>
          </Alert>
        </div>
      )}

      {canUpdate && (
        <section
          aria-label="Revoke access"
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-neutral-500/20 pt-4"
        >
          <div className="min-w-0">
            <h4 className="text-sm font-medium">Revoke access</h4>
            <p className="text-xs text-neutral-500">
              {confirmingRevoke
                ? `${workflow.name} loses access to ${grant.connection.name} straight away.`
                : 'This Workflow immediately loses access to this Connection.'}
            </p>
          </div>
          {confirmingRevoke ? (
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={revoking}
                onClick={() => setConfirmingRevoke(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="danger"
                icon={FaTimes}
                isLoading={revoking}
                onClick={revoke}
              >
                Confirm revoke
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="danger"
              icon={FaTimes}
              onClick={() => setConfirmingRevoke(true)}
            >
              Revoke
            </Button>
          )}
        </section>
      )}
    </div>
  )
}

/** "Manage" on a grant row: one dialog for when the grant ends, its temporary allows and revoking it. */
export function ManageGrantDialog({
  workflow,
  grant,
  canUpdate,
  expiryBlocker,
}: {
  workflow: { id: string; name: string }
  grant: ManagedGrant
  canUpdate: boolean
  expiryBlocker: string
}) {
  const dialogRef = useRef<DialogHandle>(null)
  return (
    <GenericDialog
      ref={dialogRef}
      title={`${canUpdate ? 'Manage access' : 'Access'} to ${grant.connection.name}`}
      size="md"
      buttonVariant="ghost"
      buttonContent={canUpdate ? 'Manage' : 'Details'}
      buttonProps={{ icon: canUpdate ? FaCog : FaRegEye }}
    >
      <GrantManager
        workflow={workflow}
        grant={grant}
        canUpdate={canUpdate}
        expiryBlocker={expiryBlocker}
        onClose={() => dialogRef.current?.closeModal()}
      />
    </GenericDialog>
  )
}

/**
 * The same dialog for a connector on the canvas, which knows only which Workflow and
 * Connection it joins: it opens at once and reads the grant from the Agent's detail.
 */
export function CanvasGrantDialog({
  organisationId,
  agentId,
  workflow,
  connection,
  canReadCredentials,
  workflowsHref,
  onDone,
}: {
  organisationId: string
  agentId: string
  workflow: { id: string; name: string }
  connection: { id: string; name: string }
  canReadCredentials: boolean
  /** The Agent's Workflows tab, where the grant sits among the Workflow's others. */
  workflowsHref: string
  onDone: () => void
}) {
  const dialogRef = useRef<DialogHandle>(null)
  useEffect(() => dialogRef.current?.openModal(), [])
  const { data, loading, error } = useQuery(GetAgentDetail, {
    variables: { organisationId, agentId, includeRequests: false },
    fetchPolicy: 'cache-and-network',
  })
  const found: ManagedGrant | null =
    (data?.agentWorkflows || [])
      .find((candidate: { id: string } | null) => candidate?.id === workflow.id)
      ?.grants?.find(
        (candidate: ManagedGrant | null) => candidate?.connection.id === connection.id
      ) ?? null
  // Kept while the dialog closes, so revoking does not flash "no longer has access".
  const shown = useRef<ManagedGrant | null>(null)
  const [closing, setClosing] = useState(false)
  if (found) shown.current = found
  const grant = found ?? (closing ? shown.current : null)
  return (
    <GenericDialog ref={dialogRef} title={`Manage access to ${connection.name}`} size="md">
      {grant ? (
        <GrantManager
          workflow={workflow}
          grant={grant}
          canUpdate
          expiryBlocker={grantExpiryBlocker(grant, { canUpdateWorkflow: true, canReadCredentials })}
          onDone={onDone}
          onClose={() => {
            setClosing(true)
            dialogRef.current?.closeModal()
          }}
        />
      ) : loading ? (
        <div className="flex justify-center py-10">
          <Spinner size="md" />
        </div>
      ) : (
        <p role={error ? 'alert' : undefined} className="py-6 text-sm text-neutral-500">
          {error
            ? `This access could not be loaded: ${error.message}`
            : `${workflow.name} no longer has access to ${connection.name}.`}
        </p>
      )}
      <div className="flex justify-start pt-3">
        <Link
          href={workflowsHref}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-500 hover:text-emerald-600 dark:text-emerald-400 dark:hover:text-emerald-500"
        >
          Open this Agent&apos;s Workflows <FaArrowRight aria-hidden="true" className="size-2.5" />
        </Link>
      </div>
    </GenericDialog>
  )
}

export type ExpiredConnection = {
  connectionId: string
  connectionName: string
  serviceType: string
  expiredAt: string
}

/** Reads the expired Connections off a Workflow, ignoring anything not shaped like one. */
export const readExpiredConnections = (value: unknown): ExpiredConnection[] =>
  Array.isArray(value)
    ? value.flatMap((item): ExpiredConnection[] =>
        item &&
        typeof item === 'object' &&
        typeof item.connectionId === 'string' &&
        typeof item.connectionName === 'string' &&
        typeof item.serviceType === 'string' &&
        typeof item.expiredAt === 'string'
          ? [
              {
                connectionId: item.connectionId,
                connectionName: item.connectionName,
                serviceType: item.serviceType,
                expiredAt: item.expiredAt,
              },
            ]
          : []
      )
    : []

/** A quiet, collapsed note of grants that ended on their own, each with a way to grant it again. */
export function ExpiredConnections({
  workflowId,
  agent,
  expired,
  grantable,
  canGrant,
}: {
  workflowId: string
  agent: AppAccessAgent
  expired: ExpiredConnection[]
  /** Connections that can be granted now: active and not already granted. */
  grantable: Array<{
    id: string
    name: string
    serviceType: string
    app: AppRef | null
    environments: EnvironmentRef[]
  }>
  canGrant: boolean
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  if (expired.length === 0) return null
  return (
    <div className="border-t border-neutral-500/10 px-4 py-1.5">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-expired`}
        onClick={() => setOpen((current) => !current)}
        className="flex max-w-full items-center gap-1.5 text-left text-2xs text-neutral-500 hover:text-neutral-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 dark:hover:text-neutral-300"
      >
        {open ? <FaChevronDown aria-hidden="true" /> : <FaChevronRight aria-hidden="true" />}
        <span className="truncate">
          Access ended: {expired.map((item) => item.connectionName).join(', ')}
        </span>
      </button>
      {open && (
        <ul id={`${id}-expired`} className="mt-1 divide-y divide-neutral-500/10">
          {expired.map((item) => {
            const connection = grantable.find((candidate) => candidate.id === item.connectionId)
            return (
              <li
                key={item.connectionId}
                className="flex items-center justify-between gap-3 py-1 text-xs"
              >
                <span className="min-w-0 truncate">
                  <span className="font-medium">{item.connectionName}</span>{' '}
                  <span className="text-neutral-500">{describeExpiry(item.expiredAt)}</span>
                </span>
                {canGrant && connection && (
                  <GrantWorkflowDialog
                    workflowId={workflowId}
                    agent={agent}
                    connections={[connection]}
                    initialConnectionId={connection.id}
                    triggerLabel="Add again"
                  />
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
