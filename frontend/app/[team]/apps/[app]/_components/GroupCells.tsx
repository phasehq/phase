'use client'

import { DynamicSecretType, EnvironmentType, RotatingSecretType } from '@/apollo/graphql'
import { CreateLeaseDialog } from '@/ee/components/secrets/dynamic/CreateLeaseDialog'
import { DeleteDynamicSecretDialog } from '@/ee/components/secrets/dynamic/DeleteDynamicSecretDialog'
import { ManageLeasesDialog } from '@/ee/components/secrets/dynamic/ManageLeasesDialog'
import { UpdateDynamicSecretDialog } from '@/ee/components/secrets/dynamic/UpdateDynamicSecretDialog'
import { RotationStatusBadge } from '@/ee/components/secrets/rotation/RotationStatusBadge'
import { useRotationStatus } from '@/ee/components/secrets/rotation/useRotationStatus'
import clsx from 'clsx'
import { memo } from 'react'

export const DynamicSecretActions = memo(function DynamicSecretActions({
  secret,
  environment,
  onChanged,
}: {
  secret: DynamicSecretType
  environment: EnvironmentType
  /** Refreshes the grid after an edit or delete */
  onChanged: () => void
}) {
  return (
    <div className="group/dynamic relative h-full min-h-8">
      <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center truncate text-2xs text-neutral-500 transition-opacity group-focus-within/dynamic:opacity-0 group-hover/dynamic:opacity-0">
        Generated on lease
      </span>
      {/* Laid over the cell, a text line tall: hidden buttons must not set the header's height */}
      <div className="absolute inset-y-0 left-0 z-10 flex items-center gap-1 bg-zinc-200 px-2 opacity-0 transition-opacity group-focus-within/dynamic:opacity-100 group-hover/dynamic:opacity-100 dark:bg-zinc-900 [&_button]:h-6 [&_button]:px-2 [&_button]:py-0">
        <CreateLeaseDialog secret={secret} />
        <ManageLeasesDialog secret={secret} />
        <UpdateDynamicSecretDialog secret={secret} environment={environment} onUpdated={onChanged} />
        <DeleteDynamicSecretDialog secret={secret} onDeleted={onChanged} />
      </div>
    </div>
  )
})

/** A rotating secret's health and next rotation in one env; opens its manage dialog */
export const RotationStatusCell = memo(function RotationStatusCell({
  rotatingSecret,
  onManage,
}: {
  rotatingSecret: RotatingSecretType
  onManage: (rotatingSecretId: string) => void
}) {
  const status = useRotationStatus(rotatingSecret)
  const envName = rotatingSecret.environment?.name ?? 'this environment'

  return (
    <button
      type="button"
      onClick={() => onManage(rotatingSecret.id)}
      title={`Manage ${rotatingSecret.name} in ${envName}${status ? ` (${status.label})` : ''}`}
      className="flex h-full min-h-8 w-full min-w-0 items-center gap-2 px-3 py-1.5 transition-colors hover:bg-zinc-300/50 dark:hover:bg-zinc-800"
    >
      <RotationStatusBadge
        health={rotatingSecret.health}
        isActive={rotatingSecret.isActive}
        showLabel={!status}
      />
      {status && <span className={clsx('truncate text-2xs', status.tone)}>{status.label}</span>}
    </button>
  )
})
