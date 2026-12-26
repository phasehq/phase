'use client'

import {
  ApiRotatingSecretCredentialStatusChoices,
  ApiRotatingSecretHealthChoices,
  RotatingSecretCredentialType,
  RotatingSecretEventType,
  RotatingSecretType,
  RotationExistingCredentialType,
  RotationProviderType,
  RotationTakeOverInput,
} from '@/apollo/graphql'
import Accordion from '@/components/common/Accordion'
import { Alert } from '@/components/common/Alert'
import { Button } from '@/components/common/Button'
import { Checkbox } from '@/components/common/Checkbox'
import CopyButton from '@/components/common/CopyButton'
import GenericDialog from '@/components/common/GenericDialog'
import { GetRotatingSecrets } from '@/graphql/queries/secrets/rotation/getRotatingSecrets.gql'
import { GetRotationExistingCredentials } from '@/graphql/queries/secrets/rotation/getRotationExistingCredentials.gql'
import { GetRotationProviders } from '@/graphql/queries/secrets/rotation/getRotationProviders.gql'
import { DeleteRotatingSecretOP } from '@/graphql/mutations/environments/secrets/rotation/deleteRotatingSecret.gql'
import { PauseRotatingSecretOP } from '@/graphql/mutations/environments/secrets/rotation/pauseRotatingSecret.gql'
import { ResumeRotatingSecretOP } from '@/graphql/mutations/environments/secrets/rotation/resumeRotatingSecret.gql'
import { RevokeRotatingSecretCredentialOP } from '@/graphql/mutations/environments/secrets/rotation/revokeRotatingSecretCredential.gql'
import { RotateRotatingSecretOP } from '@/graphql/mutations/environments/secrets/rotation/rotateRotatingSecret.gql'
import { TakeOverRotatingSecretCredentialsOP } from '@/graphql/mutations/environments/secrets/rotation/takeOverRotatingSecretCredentials.gql'
import { organisationContext } from '@/contexts/organisationContext'
import { applyingChange } from '@/utils/rotation'
import { awsRotatedUser } from '@/utils/syncing/aws'
import { humanReadableDurationLong, relativeTimeFromDates } from '@/utils/time'
import { Disclosure, Tab, Transition } from '@headlessui/react'
import { useApolloClient, useMutation, useQuery } from '@apollo/client'
import clsx from 'clsx'
import {
  forwardRef,
  Fragment,
  useContext,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'
import {
  FaArrowRotateRight,
  FaArrowsRotate,
  FaArrowUpRightFromSquare,
  FaChevronDown,
  FaCircleExclamation,
  FaGear,
  FaPause,
  FaPlay,
  FaTrashCan,
} from 'react-icons/fa6'
import { flushSync } from 'react-dom'
import { toast } from 'react-toastify'

import { EditRotatingSecretDialog } from './EditRotatingSecretDialog'
import { ExistingKeysDialog } from './ExistingKeysDialog'
import { RotationEventTimeline } from './RotationEventTimeline'
import { RotationStatusBadge } from './RotationStatusBadge'

type ManageRotatingSecretDialogRef = {
  openModal: () => void
  closeModal: () => void
}

const formatDuration = (seconds: number | null | undefined) =>
  seconds == null ? '—' : humanReadableDurationLong(seconds)

type StatusStyle = { color: string; bg: string; ring: string; label: string }

const CREDENTIAL_STATUS_STYLES: Partial<
  Record<ApiRotatingSecretCredentialStatusChoices | string, StatusStyle>
> = {
  [ApiRotatingSecretCredentialStatusChoices.Active]: {
    color: 'text-emerald-500',
    bg: 'bg-emerald-400/10',
    ring: 'ring-emerald-400/30',
    label: 'Active',
  },
  [ApiRotatingSecretCredentialStatusChoices.Expiring]: {
    color: 'text-blue-500',
    bg: 'bg-blue-400/10',
    ring: 'ring-blue-400/30',
    label: 'Expiring',
  },
  [ApiRotatingSecretCredentialStatusChoices.Revoking]: {
    color: 'text-amber-500',
    bg: 'bg-amber-400/10',
    ring: 'ring-amber-400/30',
    label: 'Revoking',
  },
  [ApiRotatingSecretCredentialStatusChoices.Revoked]: {
    color: 'text-zinc-500',
    bg: 'bg-zinc-400/10',
    ring: 'ring-zinc-400/30',
    label: 'Revoked',
  },
  [ApiRotatingSecretCredentialStatusChoices.MintFailed]: {
    color: 'text-red-500',
    bg: 'bg-red-400/10',
    ring: 'ring-red-400/30',
    label: 'Mint failed',
  },
  [ApiRotatingSecretCredentialStatusChoices.RevokeFailed]: {
    color: 'text-red-500',
    bg: 'bg-red-400/10',
    ring: 'ring-red-400/30',
    label: 'Revoke failed',
  },
  [ApiRotatingSecretCredentialStatusChoices.External]: {
    color: 'text-blue-500',
    bg: 'bg-blue-400/10',
    ring: 'ring-blue-400/30',
    label: 'Not made by Phase',
  },
  [ApiRotatingSecretCredentialStatusChoices.Pending]: {
    color: 'text-blue-500',
    bg: 'bg-blue-400/10',
    ring: 'ring-blue-400/30',
    label: 'Rotating in AWS',
  },
}

const FALLBACK_STATUS_STYLE: StatusStyle = {
  color: 'text-neutral-500',
  bg: 'bg-neutral-400/10',
  ring: 'ring-neutral-400/30',
  label: 'Unknown',
}

const URGENT_EXPIRING_STYLE: StatusStyle = {
  color: 'text-amber-500',
  bg: 'bg-amber-400/10',
  ring: 'ring-amber-400/30',
  label: 'Expiring soon',
}

const URGENT_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * Pick the credential ID the user can cross-reference on the provider's own
 * dashboard. The internal `providerCredentialId` is what the engine uses
 * to revoke, but it can be opaque (for example, OpenAI's `{project}:{sa_id}`)
 * and isn't directly searchable in the provider UI.
 */
const REDACTED_PLACEHOLDERS = new Set(['***', 'REDACTED'])

const usableMetadataString = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || REDACTED_PLACEHOLDERS.has(trimmed)) return null
  return trimmed
}

const getProviderCredentialDisplay = (
  credential: RotatingSecretCredentialType,
  provider: string | null | undefined,
  credentialIdLabel: string
): { value: string; label: string } => {
  const metadata = (credential.metadata as Record<string, unknown> | null) ?? {}
  const fallback = credential.providerCredentialId || credential.id
  switch (provider) {
    case 'openai': {
      const apiKeyId = usableMetadataString(metadata.api_key_id)
      if (apiKeyId) return { value: apiKeyId, label: 'OpenAI API key ID' }

      // The `service_account_id` is also searchable on the OpenAI dashboard
      // (Service Accounts page) and is preserved when api_key_id was
      // redacted by the older sanitizer.
      const serviceAccountId =
        usableMetadataString(metadata.service_account_id) ??
        (credential.providerCredentialId?.includes(':')
          ? credential.providerCredentialId.split(':', 2)[1]
          : null)
      if (serviceAccountId) {
        return { value: serviceAccountId, label: 'OpenAI service account ID' }
      }
      return { value: fallback, label: 'Credential ID' }
    }
    case 'litellm': {
      const keyAlias = usableMetadataString(metadata.key_alias)
      if (keyAlias) return { value: keyAlias, label: 'LiteLLM key alias' }
      const keyId = credential.providerCredentialId
      if (keyId) return { value: keyId, label: 'LiteLLM key ID' }
      return { value: fallback, label: 'Credential ID' }
    }
    default: {
      // Providers whose revoke ID is composite store the searchable part here. AWS's ends with it.
      const displayId =
        usableMetadataString(metadata.display_id) ??
        (provider?.startsWith('aws') ? credential.providerCredentialId?.split(':').pop() : null)
      if (displayId) return { value: displayId, label: credentialIdLabel }
      return {
        value: fallback,
        label: credential.providerCredentialId ? credentialIdLabel : 'Credential ID',
      }
    }
  }
}

const CredentialCard = ({
  credential,
  provider,
  credentialIdLabel,
  onRevoke,
}: {
  credential: RotatingSecretCredentialType
  provider: string | null | undefined
  credentialIdLabel: string
  onRevoke: (credential: RotatingSecretCredentialType) => void
}) => {
  const baseStyle = CREDENTIAL_STATUS_STYLES[credential.status] ?? FALLBACK_STATUS_STYLE
  const isUrgentExpiry =
    credential.status === ApiRotatingSecretCredentialStatusChoices.Expiring &&
    credential.expireAt !== null &&
    credential.expireAt !== undefined &&
    new Date(credential.expireAt).getTime() - Date.now() < URGENT_WINDOW_MS
  const style = isUrgentExpiry ? URGENT_EXPIRING_STYLE : baseStyle
  const isExternal = credential.status === ApiRotatingSecretCredentialStatusChoices.External
  const createdAt = isExternal
    ? (credential.metadata?.create_date ?? credential.createdAt)
    : credential.createdAt
  const isTerminal =
    credential.status === ApiRotatingSecretCredentialStatusChoices.Revoked ||
    credential.status === ApiRotatingSecretCredentialStatusChoices.RevokeFailed ||
    credential.revokedAt !== null
  // Active credentials are currently served; rotate (which mints a replacement) instead of revoking.
  const canRevoke =
    !isTerminal &&
    credential.status !== ApiRotatingSecretCredentialStatusChoices.Active &&
    credential.status !== ApiRotatingSecretCredentialStatusChoices.Pending
  const badgeLabel =
    credential.status === ApiRotatingSecretCredentialStatusChoices.Expiring &&
    credential.expireAt
      ? `Expiring ${relativeTimeFromDates(new Date(credential.expireAt))}`
      : style.label
  const { value: displayId, label } = getProviderCredentialDisplay(
    credential,
    provider,
    credentialIdLabel
  )
  return (
    <div className="grid items-center gap-x-4 gap-y-1 py-3 sm:grid-cols-[10rem_minmax(0,1fr)_auto_9rem]">
      <div>
        <span
          className={clsx(
            'text-2xs font-medium rounded-full px-2 py-0.5 ring-1 ring-inset whitespace-nowrap',
            style.color,
            style.bg,
            style.ring
          )}
        >
          {badgeLabel}
        </span>
      </div>
      <div className="min-w-0">
        <div className="-ml-3">
          <CopyButton value={displayId} buttonVariant="ghost" title={`Copy ${label}`}>
            <span
              className="font-mono text-2xs text-neutral-500"
              title={`${label}: ${displayId}`}
            >
              {displayId}
            </span>
          </CopyButton>
        </div>
        {isExternal && (
          <div className="text-2xs text-neutral-500">Phase deletes it at the next rotation.</div>
        )}
        {credential.lastFailureReason &&
          credential.status !== ApiRotatingSecretCredentialStatusChoices.Revoked && (
            <div className="text-2xs text-red-500 flex items-start gap-1">
              <FaCircleExclamation className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{credential.lastFailureReason}</span>
            </div>
          )}
      </div>
      <div className="empty:hidden sm:empty:block">
        {canRevoke && (
          <Button variant="danger" onClick={() => onRevoke(credential)} icon={FaTrashCan}>
            Revoke now
          </Button>
        )}
      </div>
      <div className="text-2xs text-neutral-500 sm:text-right">
        <div>Created {createdAt && relativeTimeFromDates(new Date(createdAt))}</div>
        {credential.revokedAt &&
          credential.status !== ApiRotatingSecretCredentialStatusChoices.Revoking && (
            <div>Revoked {relativeTimeFromDates(new Date(credential.revokedAt))}</div>
          )}
      </div>
    </div>
  )
}

const DangerTitle = ({ children }: { children: string }) => (
  <div className="flex items-center gap-2 text-zinc-900 dark:text-zinc-100">
    <FaCircleExclamation className="text-red-500" />
    <span className="text-base font-semibold">{children}</span>
  </div>
)

const LifetimeBar = ({
  rotatingSecret,
}: {
  rotatingSecret: RotatingSecretType
}) => {
  const isPaused = !rotatingSecret.isActive
  const isAdding = !isPaused && applyingChange(rotatingSecret) === 'adding'
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    // Stop ticking while paused — the timer is frozen at pausedRemainingSeconds.
    // Otherwise tick every second so the bar animates smoothly between the
    // 30s server polls. The poll re-anchors via nextRotationAt prop changes.
    if (isPaused) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [isPaused])

  const intervalSec = rotatingSecret.rotationIntervalSeconds ?? 0

  const credentials = (rotatingSecret.credentials ?? []) as RotatingSecretCredentialType[]
  const activeCred = credentials.find(
    (c) => c.status === ApiRotatingSecretCredentialStatusChoices.Active
  )

  if (!activeCred?.createdAt || intervalSec <= 0) {
    return null
  }

  const intervalMs = intervalSec * 1000
  // Anchor on next_rotation_at (or paused_remaining when paused) — both are
  // kept correct by the engine across pause/resume. Anchoring on the active
  // credential's createdAt would double-count paused wall-clock time.
  const remainingMs = isPaused
    ? (rotatingSecret.pausedRemainingSeconds ?? 0) * 1000
    : rotatingSecret.nextRotationAt && !isAdding
      ? Math.max(0, new Date(rotatingSecret.nextRotationAt).getTime() - now)
      : 0
  const elapsedMs = Math.max(0, Math.min(intervalMs, intervalMs - remainingMs))
  const remainingPct = Math.max(0, Math.min(100, (remainingMs / intervalMs) * 100))
  // Rotation due but worker hasn't picked the job up yet (typically 10–15s).
  const isRotating = !isPaused && remainingMs <= 0

  const barColor = (() => {
    if (isRotating) return 'bg-blue-400 animate-pulse'
    if (isPaused) return 'bg-neutral-400'
    switch (rotatingSecret.health) {
      case ApiRotatingSecretHealthChoices.Failed:
        return 'bg-red-500'
      case ApiRotatingSecretHealthChoices.Degraded:
        return 'bg-amber-500'
      default:
        return remainingPct <= 10 ? 'bg-amber-400' : 'bg-emerald-500'
    }
  })()

  const formatMs = (ms: number) => {
    const total = Math.floor(ms / 1000)
    if (total < 60) return `${total}s`
    const m = Math.round(total / 60)
    if (m < 60) return `${m}m`
    const h = Math.floor(m / 60)
    if (h < 24) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`
    const d = Math.floor(h / 24)
    return `${d}d${h % 24 ? ` ${h % 24}h` : ''}`
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-2xs text-neutral-500">
        <span>Current credential lifetime</span>
        <span>
          {formatMs(elapsedMs)} elapsed
          <span className="mx-1">·</span>
          {isPaused
            ? `paused, ${formatMs(remainingMs)} left`
            : isRotating
              ? 'rotating now'
              : `rotates in ${formatMs(remainingMs)}`}
        </span>
      </div>
      <div className="relative h-1 w-full rounded-sm bg-neutral-300 dark:bg-neutral-600 overflow-hidden">
        <div
          className={clsx(
            'absolute inset-y-0 left-0 rounded-sm transition-all duration-1000 ease-linear',
            barColor
          )}
          style={{ width: isRotating ? '100%' : `${remainingPct}%` }}
        />
      </div>
    </div>
  )
}

interface ManageRotatingSecretDialogProps {
  rotatingSecret: RotatingSecretType
}

export const ManageRotatingSecretDialog = forwardRef<
  ManageRotatingSecretDialogRef,
  ManageRotatingSecretDialogProps
>(({ rotatingSecret: initialRotatingSecret }, ref) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const dialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  const editRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)

  useImperativeHandle(ref, () => ({
    openModal: () => dialogRef.current?.openModal(),
    closeModal: () => dialogRef.current?.closeModal(),
  }))

  const [tab, setTab] = useState(0)
  const [isOpen, setIsOpen] = useState(false)

  const { data: liveData } = useQuery(GetRotatingSecrets, {
    variables: { secretId: initialRotatingSecret.id, orgId: organisation?.id },
    fetchPolicy: 'cache-and-network',
    pollInterval: 5000,
    skip: !isOpen || !organisation,
  })
  const rotatingSecret: RotatingSecretType =
    (liveData?.rotatingSecrets?.[0] as RotatingSecretType | undefined) ?? initialRotatingSecret

  const { data: providersData } = useQuery(GetRotationProviders, { skip: !isOpen })
  const providerMeta = (
    providersData?.rotationProviders as RotationProviderType[] | undefined
  )?.find((p) => p.id === rotatingSecret.provider)
  const credentialIdLabel = providerMeta?.credentialIdLabel ?? 'Credential ID'

  // By name: whichever of the grid's rows and group headers, and this dialog's own copy, are mounted
  const refetchQueries = ['GetAppSecrets', 'GetRotatingSecrets']

  const [rotateNow, { loading: rotating }] = useMutation(RotateRotatingSecretOP, { refetchQueries })
  const [pause, { loading: pausing }] = useMutation(PauseRotatingSecretOP, { refetchQueries })
  const [resume, { loading: resuming }] = useMutation(ResumeRotatingSecretOP, { refetchQueries })
  const [deleteSecret, { loading: deleting }] = useMutation(DeleteRotatingSecretOP, {
    refetchQueries,
  })
  const [revokeCredential, { loading: revoking }] = useMutation(RevokeRotatingSecretCredentialOP, {
    refetchQueries,
  })
  const [takeOver, { loading: takingOver }] = useMutation(TakeOverRotatingSecretCredentialsOP, {
    refetchQueries,
    context: { suppressGlobalErrorToast: true },
  })
  // Keys Phase didn't make can be what stops it from rotating
  const { data: existingData, refetch: refetchExisting } = useQuery(
    GetRotationExistingCredentials,
    {
      variables: { rotatingSecretId: rotatingSecret.id },
      skip: !isOpen || !rotatingSecret.lastFailureReason,
      fetchPolicy: 'network-only',
      context: { suppressGlobalErrorToast: true },
    }
  )
  const existingKeys: RotationExistingCredentialType[] =
    existingData?.rotationExistingCredentials ?? []

  const apollo = useApolloClient()
  const [refreshing, setRefreshing] = useState(false)
  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      await apollo.refetchQueries({ include: [GetRotatingSecrets] })
    } finally {
      setRefreshing(false)
    }
  }

  const rotateConfirmRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  const [rotateAcknowledged, setRotateAcknowledged] = useState(false)
  // Headless UI Dialog still fires onClose on outside-click even when
  // `static` is set, so a stacked child treats every click inside it as
  // "outside" of the parent. Veto parent-close through GenericDialog's
  // `canClose` while a child is up.
  const [childDialogOpen, setChildDialogOpen] = useState(false)

  // Headless UI's nested-dialog outside-click watcher swallows Listbox
  // clicks, so we swap Manage out for Edit instead of stacking them.
  const openEditDialog = () => {
    dialogRef.current?.closeModal()
    setTimeout(() => editRef.current?.openModal(), 0)
  }

  const handleEditClose = () => {
    setChildDialogOpen(false)
    setTimeout(() => dialogRef.current?.openModal(), 0)
  }

  const openRotateConfirm = () => {
    setRotateAcknowledged(false)
    setChildDialogOpen(true)
    rotateConfirmRef.current?.openModal()
  }

  const handleRotate = async () => {
    try {
      await rotateNow({ variables: { rotatingSecretId: rotatingSecret.id } })
      toast.success('Rotation triggered')
      rotateConfirmRef.current?.closeModal()
    } catch (e: any) {
      toast.error(e.message ?? 'Rotation failed')
    }
  }

  const handleTogglePause = async () => {
    try {
      if (rotatingSecret.isActive) {
        await pause({ variables: { rotatingSecretId: rotatingSecret.id } })
        toast.success('Rotation paused')
      } else {
        await resume({ variables: { rotatingSecretId: rotatingSecret.id } })
        toast.success('Rotation resumed')
      }
    } catch (e: any) {
      toast.error(e.message ?? 'Operation failed')
    }
  }

  const existingKeysRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)

  const openExistingKeys = () => {
    setChildDialogOpen(true)
    existingKeysRef.current?.openModal()
  }

  const handleTakeOver = async (keys: RotationTakeOverInput[]) => {
    try {
      await takeOver({ variables: { rotatingSecretId: rotatingSecret.id, takeOver: keys } })
      toast.success('Key deleted. Rotating now.')
    } catch (e: any) {
      toast.error(e.message ?? 'Could not delete the key')
    }
    existingKeysRef.current?.closeModal()
    refetchExisting()
  }

  const deleteConfirmRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  const [deleteAcknowledged, setDeleteAcknowledged] = useState(false)

  const openDeleteConfirm = () => {
    setDeleteAcknowledged(false)
    setChildDialogOpen(true)
    deleteConfirmRef.current?.openModal()
  }

  const handleDelete = async () => {
    try {
      await deleteSecret({ variables: { rotatingSecretId: rotatingSecret.id } })
      toast.success('Rotating secret deleted')
      // Flushed, so this dialog's `canClose` no longer sees the child open
      flushSync(() => deleteConfirmRef.current?.closeModal())
      dialogRef.current?.closeModal()
    } catch (e: any) {
      toast.error(e.message ?? 'Delete failed')
    }
  }

  const revokeConfirmRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  const [revokeTarget, setRevokeTarget] = useState<RotatingSecretCredentialType | null>(null)

  const openRevokeConfirm = (credential: RotatingSecretCredentialType) => {
    setRevokeTarget(credential)
    setChildDialogOpen(true)
    revokeConfirmRef.current?.openModal()
  }

  const handleRevokeCredential = async () => {
    try {
      await revokeCredential({ variables: { credentialId: revokeTarget?.id } })
      toast.success('Revoking the credential')
      revokeConfirmRef.current?.closeModal()
    } catch (e: any) {
      toast.error(e.message ?? 'Revoke failed')
    }
  }

  const liveCredentialCount = (
    (rotatingSecret.credentials ?? []) as RotatingSecretCredentialType[]
  ).filter(
    (c) =>
      c.status !== ApiRotatingSecretCredentialStatusChoices.Revoked &&
      c.status !== ApiRotatingSecretCredentialStatusChoices.RevokeFailed &&
      c.status !== ApiRotatingSecretCredentialStatusChoices.MintFailed
  ).length

  const applying = applyingChange(rotatingSecret)
  const isBusy = Boolean(applying && providerMeta?.appliesSlowly)
  const credentials = (rotatingSecret.credentials ?? []) as RotatingSecretCredentialType[]
  const servedCredential = credentials.find(
    (c) => c.status === ApiRotatingSecretCredentialStatusChoices.Active
  )
  // The first credential is served before the provider has applied it
  const activeCredential =
    servedCredential ??
    credentials.find((c) => c.status === ApiRotatingSecretCredentialStatusChoices.Pending)
  const awsUser = activeCredential && awsRotatedUser(rotatingSecret.provider, activeCredential)

  // Deleting the rotating secret leaves these alone
  const externalCount = (
    (rotatingSecret.credentials ?? []) as RotatingSecretCredentialType[]
  ).filter((c) => c.status === ApiRotatingSecretCredentialStatusChoices.External).length
  const ownCredentialCount = liveCredentialCount - externalCount

  const secretCount = rotatingSecret.keyMap?.length ?? 0
  const createdUser =
    rotatingSecret.config?.user_mode === 'create'
      ? (rotatingSecret.config.new_user_id ?? rotatingSecret.config.new_user_name)
      : null

  return (
    <>
    <EditRotatingSecretDialog
      ref={editRef}
      rotatingSecret={rotatingSecret}
      onClose={handleEditClose}
    />
    <GenericDialog
      ref={rotateConfirmRef}
      title="Rotate now"
      dialogTitle={<DangerTitle>Rotate now</DangerTitle>}
      size="md"
      onClose={() => {
        setRotateAcknowledged(false)
        setChildDialogOpen(false)
      }}
    >
      <div className="space-y-4 pt-2 text-sm text-zinc-700 dark:text-zinc-300">
        <p>
          Phase creates a new credential now, then revokes{' '}
          {liveCredentialCount === 1
            ? 'the current one'
            : `all ${liveCredentialCount} current ones`}{' '}
          <span className="font-semibold">immediately</span>, without waiting for the revocation
          delay.
        </p>
        <Alert variant="warning" icon size="md">
          <span>
            Any client still using the previous secret will face
            authentication errors until they pick up the new secret value.
            {providerMeta?.appliesSlowly &&
              ' AWS can take a few minutes to accept the new one, so clients may not connect until then.'}
          </span>
        </Alert>
        <Checkbox
          checked={rotateAcknowledged}
          onChange={setRotateAcknowledged}
          label="I understand that all live credentials will be revoked immediately."
        />
        <div className="flex justify-between gap-2 pt-4">
          <Button
            variant="secondary"
            onClick={() => rotateConfirmRef.current?.closeModal()}
          >
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={handleRotate}
            isLoading={rotating}
            disabled={!rotateAcknowledged}
            icon={FaArrowsRotate}
          >
            Rotate now
          </Button>
        </div>
      </div>
    </GenericDialog>
    <ExistingKeysDialog
      ref={existingKeysRef}
      keys={existingKeys}
      full
      nextRotation="the next rotation"
      confirmLabel="Delete key and rotate"
      loading={takingOver}
      onConfirm={handleTakeOver}
      onClose={() => setChildDialogOpen(false)}
    />
    <GenericDialog
      ref={deleteConfirmRef}
      title="Delete rotating secret"
      dialogTitle={<DangerTitle>Delete rotating secret</DangerTitle>}
      size="md"
      onClose={() => {
        setDeleteAcknowledged(false)
        setChildDialogOpen(false)
      }}
    >
      <div className="space-y-4 pt-2 text-sm text-zinc-700 dark:text-zinc-300">
        <p>
          Are you sure you want to delete{' '}
          <span className="font-semibold">{rotatingSecret.name}</span>? Phase will immediately:
        </p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Delete its {secretCount === 1 ? 'secret' : `${secretCount} secrets`} from{' '}
            {rotatingSecret.environment?.name ?? 'the environment'}
          </li>
          {ownCredentialCount > 0 && (
            <li>
              Revoke its{' '}
              {ownCredentialCount === 1 ? 'live credential' : `${ownCredentialCount} live credentials`}{' '}
              at the provider
            </li>
          )}
          {createdUser && (
            <li>
              Delete the user <span className="font-semibold">{createdUser}</span>, which Phase
              created
            </li>
          )}
        </ul>
        <Alert variant="warning" icon size="md">
          <span>Any client still using these secrets will face authentication errors.</span>
        </Alert>
        <Checkbox
          checked={deleteAcknowledged}
          onChange={setDeleteAcknowledged}
          label="I understand that this cannot be undone."
        />
        <div className="flex justify-between gap-2 pt-4">
          <Button variant="secondary" onClick={() => deleteConfirmRef.current?.closeModal()}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={handleDelete}
            isLoading={deleting}
            disabled={!deleteAcknowledged}
            icon={FaTrashCan}
          >
            Delete
          </Button>
        </div>
      </div>
    </GenericDialog>
    <GenericDialog
      ref={revokeConfirmRef}
      title="Revoke credential"
      dialogTitle={<DangerTitle>Revoke credential</DangerTitle>}
      size="md"
      onClose={() => setChildDialogOpen(false)}
    >
      <div className="space-y-4 pt-2 text-sm text-zinc-700 dark:text-zinc-300">
        <p>
          Are you sure you want to revoke{' '}
          <span className="break-all font-semibold">
            {revokeTarget &&
              getProviderCredentialDisplay(revokeTarget, rotatingSecret.provider, credentialIdLabel)
                .value}
          </span>
          ? Phase revokes it at the provider immediately, without waiting for the revocation delay.
        </p>
        <Alert variant="warning" icon size="md">
          <span>Any client still using it will face authentication errors.</span>
        </Alert>
        <div className="flex justify-between gap-2 pt-4">
          <Button variant="secondary" onClick={() => revokeConfirmRef.current?.closeModal()}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={handleRevokeCredential}
            isLoading={revoking}
            icon={FaTrashCan}
          >
            Revoke now
          </Button>
        </div>
      </div>
    </GenericDialog>
    <GenericDialog
      ref={dialogRef}
      pinTop
      title={`Manage rotating secret`}
      dialogTitle={
        <div className="flex items-center gap-2 text-zinc-900 dark:text-zinc-100">
          <span className="text-base font-semibold">{rotatingSecret.name}</span>
        </div>
      }
      size="lg"
      canClose={() => !childDialogOpen}
      onOpen={() => setIsOpen(true)}
      onClose={() => setIsOpen(false)}
    >
      <div className="pt-2">
        <Tab.Group selectedIndex={tab} onChange={setTab}>
          <Tab.List className="flex gap-2 w-full border-b border-neutral-500/20">
            {['Status', 'Credentials', 'Events'].map((label) => (
              <Tab as={Fragment} key={label}>
                {({ selected }) => (
                  <div
                    className={clsx(
                      'p-2 text-xs font-medium border-b focus:outline-none text-black dark:text-white cursor-pointer',
                      selected
                        ? 'border-emerald-500 font-semibold'
                        : 'border-transparent'
                    )}
                  >
                    {label}
                  </div>
                )}
              </Tab>
            ))}
          </Tab.List>

          <Tab.Panels className="pt-4">
            {/* Status */}
            <Tab.Panel className="space-y-4 text-sm">
              <div className="flex items-center justify-between gap-2">
                <RotationStatusBadge
                  health={rotatingSecret.health}
                  isActive={rotatingSecret.isActive}
                  isApplying={Boolean(applying)}
                  size="md"
                />
                <Button variant="secondary" onClick={openEditDialog} icon={FaGear}>
                  Manage config
                </Button>
              </div>
              {applying && rotatingSecret.isActive && (
                <p className="text-xs text-neutral-500">
                  {applying === 'removing'
                    ? 'AWS is removing the old credential, which can take a few minutes.'
                    : servedCredential
                      ? 'AWS is applying the new credential, which can take a few minutes. Your secrets switch to it once it works. Until then, the current one keeps working.'
                      : 'AWS is applying the credential, which can take a few minutes. It may not work until then.'}
                </p>
              )}
              {rotatingSecret.lastFailureReason && (
                <div className="text-xs text-red-500 border border-red-500/30 bg-red-400/10 rounded p-3">
                  <div className="-mt-1.5 flex min-h-8 items-center justify-between gap-2">
                    <div className="font-semibold flex items-center gap-1">
                      <FaCircleExclamation /> Last failure
                    </div>
                    {existingKeys.length > 0 && (
                      <Button variant="outline" icon={FaTrashCan} onClick={openExistingKeys}>
                        Choose a key to delete
                      </Button>
                    )}
                  </div>
                  <div className="break-words">{rotatingSecret.lastFailureReason}</div>
                  {rotatingSecret.lastFailureAt && (
                    <div className="text-2xs text-neutral-500 mt-1">
                      {relativeTimeFromDates(new Date(rotatingSecret.lastFailureAt))}
                    </div>
                  )}
                </div>
              )}
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <div className="text-neutral-500">Provider</div>
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">
                    {providerMeta?.name ?? rotatingSecret.provider}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500">Service credentials</div>
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">
                    {rotatingSecret.authentication?.name ?? '—'}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500">Rotation interval</div>
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">
                    {formatDuration(rotatingSecret.rotationIntervalSeconds)}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500">Revocation delay</div>
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">
                    {rotatingSecret.revocationDelaySeconds
                      ? formatDuration(rotatingSecret.revocationDelaySeconds)
                      : 'None (instant)'}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500">Next rotation</div>
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">
                    {!rotatingSecret.isActive
                      ? 'Paused'
                      : applying === 'adding'
                        ? 'Once AWS is done'
                        : rotatingSecret.nextRotationAt
                          ? relativeTimeFromDates(new Date(rotatingSecret.nextRotationAt))
                          : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500">Consecutive failures</div>
                  <div className="font-medium text-zinc-900 dark:text-zinc-100">
                    {rotatingSecret.consecutiveFailureCount ?? 0}
                  </div>
                </div>
              </div>

              <LifetimeBar rotatingSecret={rotatingSecret} />

              <div className="flex items-center justify-end gap-2">
                <Button
                  variant="secondary"
                  onClick={handleTogglePause}
                  isLoading={pausing || resuming}
                  icon={rotatingSecret.isActive ? FaPause : FaPlay}
                >
                  {rotatingSecret.isActive ? 'Pause rotation' : 'Resume rotation'}
                </Button>
              </div>

              <div className="border-t border-neutral-500/20" />

              <Disclosure
                as="div"
                className="rounded-lg ring-1 ring-inset ring-red-500/30 bg-red-500/5"
              >
                {({ open }) => (
                  <>
                    <Disclosure.Button className="w-full flex items-center justify-between gap-2 p-3 focus:outline-none text-left">
                      <div>
                        <div className="flex items-center gap-2 text-red-500 font-semibold text-xs uppercase tracking-wide">
                          <FaCircleExclamation /> Danger zone
                        </div>
                        <div className="text-2xs text-neutral-500 mt-0.5">
                          Destructive actions that cannot be undone
                        </div>
                      </div>
                      <FaChevronDown
                        className={clsx(
                          'text-red-500 transition-transform duration-150 shrink-0',
                          open && 'rotate-180'
                        )}
                      />
                    </Disclosure.Button>
                    <Transition
                      enter="transition duration-100 ease-out"
                      enterFrom="transform opacity-0"
                      enterTo="transform opacity-100"
                      leave="transition duration-75 ease-out"
                      leaveFrom="transform opacity-100"
                      leaveTo="transform opacity-0"
                    >
                      <Disclosure.Panel className="px-3 pb-3 space-y-3">
                        <div className="flex items-center justify-between gap-3 border-t border-red-500/20 pt-3">
                          <div>
                            <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                              Rotate now
                            </div>
                            <div className="text-xs text-neutral-500">
                              Create a new credential and immediately revoke all live ones.
                            </div>
                          </div>
                          <Button
                            variant="danger"
                            classString="shrink-0"
                            onClick={openRotateConfirm}
                            isLoading={rotating}
                            disabled={!rotatingSecret.isActive || isBusy}
                            title={
                              !rotatingSecret.isActive
                                ? 'Resume rotation first'
                                : isBusy
                                  ? 'AWS is still applying the last change'
                                  : undefined
                            }
                            icon={FaArrowsRotate}
                          >
                            Rotate now
                          </Button>
                        </div>
                        <div className="flex items-center justify-between gap-3 border-t border-red-500/20 pt-3">
                          <div>
                            <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                              Delete rotating secret
                            </div>
                            <div className="text-xs text-neutral-500">
                              Permanently delete it and revoke all live credentials.
                            </div>
                          </div>
                          <Button
                            variant="danger"
                            classString="shrink-0"
                            onClick={openDeleteConfirm}
                            icon={FaTrashCan}
                          >
                            Delete
                          </Button>
                        </div>
                      </Disclosure.Panel>
                    </Transition>
                  </>
                )}
              </Disclosure>
            </Tab.Panel>

            {/* Credentials */}
            <Tab.Panel>
              <div className="flex flex-wrap items-center justify-end gap-1 pb-1 sm:flex-nowrap">
                {awsUser && (
                  <>
                    <div className="w-full min-w-0 break-words text-xs text-neutral-500 sm:mr-auto sm:w-auto sm:truncate">
                      <span className="font-medium text-zinc-900 dark:text-zinc-100">
                        {awsUser.user}
                      </span>{' '}
                      in AWS account {awsUser.account}
                    </div>
                    <a href={awsUser.url} target="_blank" rel="noreferrer" className="shrink-0">
                      <Button
                        variant="ghost"
                        icon={FaArrowUpRightFromSquare}
                        title={`Open ${awsUser.user} in the AWS console`}
                      >
                        View in AWS
                      </Button>
                    </a>
                  </>
                )}
                <Button
                  variant="ghost"
                  onClick={handleRefresh}
                  isLoading={refreshing}
                  icon={FaArrowRotateRight}
                  title="Refresh credentials"
                >
                  Refresh
                </Button>
              </div>
              {!rotatingSecret.credentials?.length ? (
                <div className="text-sm text-neutral-500 py-4">No credentials yet.</div>
              ) : (
                (() => {
                  const allCreds = (rotatingSecret.credentials ??
                    []) as RotatingSecretCredentialType[]
                  const liveCreds = allCreds.filter(
                    (c) =>
                      c.status !== ApiRotatingSecretCredentialStatusChoices.Revoked
                  )
                  const revokedCreds = allCreds.filter(
                    (c) =>
                      c.status === ApiRotatingSecretCredentialStatusChoices.Revoked
                  )
                  return (
                    <div className="max-h-[65vh] overflow-y-auto">
                      <div className="divide-y divide-neutral-500/20">
                        {liveCreds.map((c) => (
                          <CredentialCard
                            key={c.id}
                            credential={c}
                            provider={rotatingSecret.provider}
                            credentialIdLabel={credentialIdLabel}
                            onRevoke={openRevokeConfirm}
                          />
                        ))}
                      </div>
                      {revokedCreds.length > 0 && (
                        <Accordion
                          buttonContent={(open) => (
                            <div className="flex items-center justify-between py-3 text-xs font-medium text-zinc-900 dark:text-zinc-100">
                              {`${revokedCreds.length} revoked credential${
                                revokedCreds.length === 1 ? '' : 's'
                              }`}
                              <FaChevronDown
                                className={clsx(
                                  'text-neutral-500 transition-transform duration-150',
                                  open && 'rotate-180'
                                )}
                              />
                            </div>
                          )}
                          className="border-t border-neutral-500/20"
                        >
                          <div className="divide-y divide-neutral-500/20">
                            {revokedCreds.map((c) => (
                              <CredentialCard
                                key={c.id}
                                credential={c}
                                provider={rotatingSecret.provider}
                                credentialIdLabel={credentialIdLabel}
                                onRevoke={openRevokeConfirm}
                              />
                            ))}
                          </div>
                        </Accordion>
                      )}
                    </div>
                  )
                })()
              )}
            </Tab.Panel>

            {/* Events */}
            <Tab.Panel>
              <div className="flex justify-end pb-1">
                <Button
                  variant="ghost"
                  onClick={handleRefresh}
                  isLoading={refreshing}
                  icon={FaArrowRotateRight}
                  title="Refresh events"
                >
                  Refresh
                </Button>
              </div>
              <div className="max-h-[65vh] overflow-y-auto pr-4">
                <RotationEventTimeline
                  events={(rotatingSecret.events as RotatingSecretEventType[]) ?? []}
                />
              </div>
            </Tab.Panel>
          </Tab.Panels>
        </Tab.Group>
      </div>
    </GenericDialog>
    </>
  )
})

ManageRotatingSecretDialog.displayName = 'ManageRotatingSecretDialog'
