import { useAppPermissions } from '@/hooks/useAppPermissions'
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import { CreateSyncDialog, CreateSyncDialogHandle } from './CreateSyncDialog'
import { SyncServicePicker } from './SyncServicePicker'

export type SyncOptionsHandle = CreateSyncDialogHandle

/**
 * Where a new sync starts: the dialog that sets one up, opened from the button the page
 * shows or, with `showServices`, from a tile per service
 */
export const SyncOptions = forwardRef<
  SyncOptionsHandle,
  {
    appId: string
    /** Shows the services inline, for an app with no syncs yet */
    showServices?: boolean
    /** Opens the dialog on its list of services once loaded, e.g. from a "New sync" link */
    openOnLoad?: boolean
    disabled?: boolean
  }
>(function SyncOptions({ appId, showServices, openOnLoad, disabled }, ref) {
  const dialogRef = useRef<CreateSyncDialogHandle>(null)

  // Team-aware, and resolved once here rather than in each dialog.
  const { hasPermission } = useAppPermissions(appId)
  const userCanReadEnvs = hasPermission('Environments', 'read', true)
  const userCanCreateIntegrations = hasPermission('Integrations', 'create', true)

  useImperativeHandle(ref, () => ({
    openModal: (service?: string) => dialogRef.current?.openModal(service),
  }))

  useEffect(() => {
    if (openOnLoad && !showServices && !disabled) dialogRef.current?.openModal()
  }, [openOnLoad, showServices, disabled])

  return (
    <>
      {showServices && (
        <section className="space-y-3">
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Sync this app&apos;s secrets
            </h3>
            <p className="text-sm text-neutral-500">
              Pick a service to send an environment&apos;s secrets to. Each deploy keeps it up
              to date.
            </p>
          </div>
          <SyncServicePicker
            disabled={disabled}
            onPick={(service) => dialogRef.current?.openModal(service)}
          />
        </section>
      )}
      <CreateSyncDialog
        ref={dialogRef}
        appId={appId}
        userCanReadEnvs={userCanReadEnvs}
        userCanCreateIntegrations={userCanCreateIntegrations}
      />
    </>
  )
})
