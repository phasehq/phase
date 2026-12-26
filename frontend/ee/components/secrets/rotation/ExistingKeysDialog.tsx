'use client'

import { RotationExistingCredentialType, RotationTakeOverInput } from '@/apollo/graphql'
import { Alert } from '@/components/common/Alert'
import { Button } from '@/components/common/Button'
import { Checkbox } from '@/components/common/Checkbox'
import GenericDialog from '@/components/common/GenericDialog'
import { awsRotatedUser } from '@/utils/syncing/aws'
import { relativeTimeFromDates } from '@/utils/time'
import { RadioGroup } from '@headlessui/react'
import clsx from 'clsx'
import { forwardRef, useState } from 'react'
import {
  FaArrowUpRightFromSquare,
  FaCircleDot,
  FaCircleExclamation,
  FaRegCircle,
  FaTrashCan,
} from 'react-icons/fa6'

type ExistingKey = RotationExistingCredentialType

const DAY_MS = 24 * 60 * 60 * 1000

const olderThan = (date: string | null | undefined, days: number) =>
  Boolean(date) && Date.now() - new Date(date!).getTime() > days * DAY_MS

// AWS can take hours to report a key's first use
const neverUsed = (key: ExistingKey) =>
  key.lastUseKnown && !key.lastUsedAt && olderThan(key.createdAt, 1)

const looksUnused = (key: ExistingKey) =>
  !key.isActive || neverUsed(key) || olderThan(key.lastUsedAt, 90)

const lastUse = (key: ExistingKey) => {
  if (key.lastUsedAt)
    return `Last used ${relativeTimeFromDates(new Date(key.lastUsedAt))} by ${key.lastUsedBy}`
  if (!key.lastUseKnown) return 'Last use unknown'
  return neverUsed(key) ? 'Never used' : 'No use reported yet'
}

const BADGE = 'rounded-full px-2 py-0.5 text-2xs font-medium ring-1 ring-inset whitespace-nowrap'

const KeyDetails = ({ value }: { value: ExistingKey }) => (
  <div className="min-w-0 space-y-1">
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-mono text-xs text-zinc-900 dark:text-zinc-100">{value.name}</span>
      <span
        className={clsx(
          BADGE,
          value.isActive
            ? 'bg-emerald-400/10 text-emerald-500 ring-emerald-400/30'
            : 'bg-neutral-400/10 text-neutral-500 ring-neutral-400/30'
        )}
      >
        {value.isActive ? 'Active' : 'Inactive'}
      </span>
      {looksUnused(value) && (
        <span className={clsx(BADGE, 'bg-blue-400/10 text-blue-500 ring-blue-400/30')}>
          Looks unused
        </span>
      )}
    </div>
    <div className="text-2xs text-neutral-500">
      {value.createdAt && `Created ${relativeTimeFromDates(new Date(value.createdAt))} · `}
      {lastUse(value)}
    </div>
  </div>
)

const ROW = 'flex items-start gap-3 rounded-lg p-3 ring-1 ring-inset'

interface ExistingKeysProps {
  /** Keys on the user that Phase didn't make */
  keys: ExistingKey[]
  /** One has to go before Phase can make a key */
  full: boolean
  /** When Phase next needs the room, e.g. "the first rotation, in 30 days" */
  nextRotation: string
  confirmLabel: string
  loading: boolean
  onConfirm: (takeOver: RotationTakeOverInput[]) => void
}

/** Mounted with the dialog, so each opening starts from Phase's suggestion */
const ExistingKeys = ({
  keys,
  full,
  nextRotation,
  confirmLabel,
  loading,
  onConfirm,
  onCancel,
}: ExistingKeysProps & { onCancel: () => void }) => {
  // The likeliest to be unused first
  const lastSeen = (key: ExistingKey) => (key.lastUsedAt ? new Date(key.lastUsedAt).getTime() : 0)
  const sorted = [...keys].sort(
    (a, b) => Number(looksUnused(b)) - Number(looksUnused(a)) || lastSeen(a) - lastSeen(b)
  )
  const [pickedId, setPickedId] = useState(
    full && (sorted.length === 1 || looksUnused(sorted[0])) ? sorted[0].id : ''
  )
  const [acknowledged, setAcknowledged] = useState(false)
  const picked = sorted.find((key) => key.id === pickedId)
  const awsUser = awsRotatedUser('aws', {
    providerCredentialId: keys[0].id,
    metadata: keys[0].metadata,
  })

  return (
    <div className="space-y-4 pt-2 text-sm text-zinc-700 dark:text-zinc-300">
      <p>
        AWS allows two access keys per user, and Phase needs both: one for the new key, and one for
        the key it replaces.
      </p>

      {full && sorted.length > 1 ? (
        <RadioGroup value={pickedId} onChange={setPickedId} className="space-y-2">
          <RadioGroup.Label className="font-medium text-zinc-900 dark:text-zinc-100">
            Which one can Phase delete now?
          </RadioGroup.Label>
          {sorted.map((key) => (
            <RadioGroup.Option
              key={key.id}
              value={key.id}
              className="group cursor-pointer rounded-lg focus:outline-none"
            >
              {({ checked }) => (
                <div
                  className={clsx(
                    ROW,
                    checked
                      ? 'bg-emerald-400/5 ring-emerald-500/50'
                      : 'ring-neutral-500/20 group-hover:ring-neutral-500/50'
                  )}
                >
                  {checked ? (
                    <FaCircleDot className="mt-0.5 shrink-0 text-emerald-500" />
                  ) : (
                    <FaRegCircle className="mt-0.5 shrink-0 text-neutral-500" />
                  )}
                  <KeyDetails value={key} />
                </div>
              )}
            </RadioGroup.Option>
          ))}
        </RadioGroup>
      ) : (
        <>
          {full && <p>Phase made one of them. This one is in the way:</p>}
          <div className={clsx(ROW, 'ring-neutral-500/20')}>
            <KeyDetails value={sorted[0]} />
          </div>
        </>
      )}

      {(!full || sorted.length > 1) && (
        <p>
          {full ? 'The other one' : 'It'} keeps working until {nextRotation}. Phase deletes it then,
          so move anything that uses it to the new secrets first.
        </p>
      )}

      {picked && (
        <Alert variant="warning" icon size="md">
          <span>
            Anything still using <span className="font-mono text-xs">{picked.name}</span> stops
            working right away. AWS can&apos;t restore a deleted key.
          </span>
        </Alert>
      )}

      <Checkbox
        checked={acknowledged}
        onChange={setAcknowledged}
        label={
          full
            ? "I've checked that nothing uses this key."
            : 'I understand that Phase deletes this key at the first rotation.'
        }
      />

      <div className="flex justify-between gap-2 pt-4">
        <Button variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <div className="flex gap-2">
          {awsUser && (
            <a href={awsUser.url} target="_blank" rel="noreferrer">
              <Button variant="ghost" icon={FaArrowUpRightFromSquare}>
                View in AWS
              </Button>
            </a>
          )}
          <Button
            variant={full ? 'danger' : 'primary'}
            icon={full ? FaTrashCan : undefined}
            disabled={!acknowledged || (full && !picked)}
            isLoading={loading}
            onClick={() =>
              onConfirm(sorted.map(({ id }) => ({ id, revokeNow: full && id === pickedId })))
            }
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  )
}

/** Asks before Phase removes access keys it didn't make from the IAM user it rotates */
export const ExistingKeysDialog = forwardRef<
  { openModal: () => void; closeModal: () => void },
  ExistingKeysProps & { onClose: () => void }
>(({ onClose, ...props }, ref) => {
  const [, user] = props.keys[0]?.id.split(':') ?? []
  const title = `${user} already has ${props.full ? '2 access keys' : 'an access key'}`
  const close = () => {
    if (ref && 'current' in ref) ref.current?.closeModal()
  }

  return (
    <GenericDialog
      ref={ref}
      title={title}
      dialogTitle={
        <div className="flex items-center gap-2 text-zinc-900 dark:text-zinc-100">
          <FaCircleExclamation className="text-amber-500" />
          <span className="text-base font-semibold">{title}</span>
        </div>
      }
      size="md"
      onClose={onClose}
    >
      {props.keys.length > 0 && <ExistingKeys {...props} onCancel={close} />}
    </GenericDialog>
  )
})

ExistingKeysDialog.displayName = 'ExistingKeysDialog'
