import GenericDialog from '@/components/common/GenericDialog'
import clsx from 'clsx'
import { forwardRef, useImperativeHandle, useRef, useState } from 'react'
import { FaArrowLeft, FaBan, FaCheckCircle, FaTimesCircle } from 'react-icons/fa'
import { EmptyState } from '../common/EmptyState'
import { ProviderIcon } from './ProviderIcon'
import { SyncForm } from './SyncForm'
import { SyncServicePicker, useSyncServices } from './SyncServicePicker'

export type CreateSyncDialogHandle = {
  /** Opens on the given service's form, or on the list of services */
  openModal: (service?: string) => void
}

const Permission = ({ granted, name }: { granted: boolean; name: string }) => (
  <li className="flex items-center gap-2">
    {granted ? (
      <FaCheckCircle className="text-emerald-500" />
    ) : (
      <FaTimesCircle className="text-red-500" />
    )}
    <code
      className={clsx(granted ? 'text-neutral-500' : 'font-medium text-zinc-900 dark:text-zinc-100')}
    >
      {name}
    </code>
  </li>
)

export const CreateSyncDialog = forwardRef<
  CreateSyncDialogHandle,
  {
    appId: string
    userCanReadEnvs: boolean
    userCanCreateIntegrations: boolean
  }
>(function CreateSyncDialog({ appId, userCanReadEnvs, userCanCreateIntegrations }, ref) {
  const dialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  const [service, setService] = useState<string | null>(null)
  // Back to the list only makes sense when the list is where the dialog opened
  const [pickedHere, setPickedHere] = useState(false)

  const services = useSyncServices()
  const serviceName = services.find((s) => s.id === service)?.name ?? ''

  useImperativeHandle(ref, () => ({
    openModal: (serviceId?: string) => {
      setService(serviceId ?? null)
      setPickedHere(false)
      dialogRef.current?.openModal()
    },
  }))

  const closeModal = () => dialogRef.current?.closeModal()

  const allowed = userCanReadEnvs && userCanCreateIntegrations

  const title = service ? (
    <div className="flex min-w-0 items-center gap-2">
      {pickedHere && (
        <button
          type="button"
          onClick={() => setService(null)}
          title="All services"
          className="-ml-1 rounded-full p-1.5 text-neutral-500 transition-colors hover:bg-zinc-200 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
        >
          <FaArrowLeft className="text-xs" />
        </button>
      )}
      <span className="shrink-0 text-lg">
        <ProviderIcon providerId={service} />
      </span>
      <h3 className="truncate text-sm font-medium leading-6 text-zinc-800 dark:text-zinc-200">
        Sync to {serviceName}
      </h3>
    </div>
  ) : undefined

  return (
    <GenericDialog ref={dialogRef} title="New sync" dialogTitle={title} size="lg">
      {allowed ? (
        <div className="pt-4">
          {service ? (
            <SyncForm service={service} appId={appId} closeModal={closeModal} />
          ) : (
            <div className="space-y-3">
              <p className="text-sm text-neutral-500">
                Choose where this app&apos;s secrets should be sent.
              </p>
              <SyncServicePicker
                onPick={(serviceId) => {
                  setService(serviceId)
                  setPickedHere(true)
                }}
              />
            </div>
          )}
        </div>
      ) : (
        <EmptyState
          title="Access restricted"
          subtitle="You don't have the permissions required to set up a sync"
          graphic={
            <div className="text-neutral-300 dark:text-neutral-700 text-7xl text-center">
              <FaBan />
            </div>
          }
        >
          <div className="space-y-2 rounded-md bg-zinc-100 p-4 ring-1 ring-inset ring-neutral-500/40 dark:bg-zinc-800">
            <div className="font-medium text-zinc-900 dark:text-zinc-100">
              The following permissions are required:
            </div>
            <ul className="text-sm">
              <Permission granted={userCanReadEnvs} name="Environments:read" />
              <Permission granted={userCanCreateIntegrations} name="Integrations:create" />
            </ul>
          </div>
        </EmptyState>
      )}
    </GenericDialog>
  )
})
