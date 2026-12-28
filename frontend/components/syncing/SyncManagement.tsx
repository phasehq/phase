import { EnvironmentSyncType } from '@/apollo/graphql'
import { relativeTimeFromDates } from '@/utils/time'
import { envColor } from '@/utils/environment'
import { FaCircle, FaExclamationTriangle, FaTrashAlt } from 'react-icons/fa'
import { ReactNode, useRef } from 'react'
import { Button } from '../common/Button'
import { DeleteSyncDialog, DeleteSyncDialogHandle } from './DeleteSyncDialog'
import { useAppPermissions } from '@/hooks/useAppPermissions'
import { ServiceInfo } from './ServiceInfo'
import { syncFolderLabel } from './EnvSyncsMenu'
import { hasSyncForm, SyncForm } from './SyncForm'
import { SyncFormFooterRow, SyncFormFooterStart } from './SyncFormParts'

const Detail = ({ label, children }: { label: string; children: ReactNode }) => (
  <>
    <dt className="text-xs text-neutral-500">{label}</dt>
    <dd className="min-w-0 text-sm text-zinc-900 dark:text-zinc-100">{children}</dd>
  </>
)

/** The sync's settings, read-only for those who can't change them */
const SyncDetails = ({ sync }: { sync: EnvironmentSyncType }) => (
  <dl className="grid grid-cols-[max-content_minmax(0,1fr)] items-baseline gap-x-6 gap-y-2.5">
    <Detail label="Environment">
      <span className="flex items-center gap-1.5">
        <FaCircle
          aria-hidden
          className="shrink-0 text-[6px]"
          style={{ color: envColor(sync.environment) }}
        />
        {sync.environment.name}
      </span>
    </Detail>
    <Detail label="Folder">
      <code className="font-mono text-xs">{syncFolderLabel(sync.path)}</code>
    </Detail>
    <Detail label="Destination">
      <ServiceInfo sync={sync} showMetadata />
    </Detail>
    <Detail label="Credentials">
      {sync.authentication ? (
        sync.authentication.name
      ) : (
        <span className="flex items-center gap-1.5 text-amber-600 dark:text-amber-500">
          <FaExclamationTriangle aria-hidden className="text-xs" /> None set
        </span>
      )}
    </Detail>
  </dl>
)

export const SyncManagement = (props: { sync: EnvironmentSyncType; closeModal?: () => void }) => {
  const { sync, closeModal } = props

  const deleteDialogRef = useRef<DeleteSyncDialogHandle>(null)

  const { hasPermission } = useAppPermissions(sync.environment.app.id)

  const userCanUpdateSyncs = hasPermission('Integrations', 'update', true)
  const userCanDeleteSyncs = hasPermission('Integrations', 'delete', true)
  // The settings form lists the service's resources, which needs the credentials read
  const userCanReadCredentials = hasPermission('IntegrationCredentials', 'read')

  const service = sync.serviceInfo?.id ?? ''
  const editable = userCanUpdateSyncs && userCanReadCredentials && hasSyncForm(service)

  const footerStart = (
    <>
      {userCanDeleteSyncs && (
        <Button
          type="button"
          variant="danger"
          icon={FaTrashAlt}
          onClick={() => deleteDialogRef.current?.openModal()}
        >
          Delete sync
        </Button>
      )}
      <span className="text-2xs text-neutral-500">
        Created {relativeTimeFromDates(new Date(sync.createdAt))}
      </span>
    </>
  )

  return (
    <SyncFormFooterStart.Provider value={footerStart}>
      <div className="space-y-5">
        {editable ? (
          <SyncForm
            service={service}
            appId={sync.environment.app.id}
            sync={sync}
            closeModal={closeModal ?? (() => {})}
          />
        ) : (
          <>
            <SyncDetails sync={sync} />
            <SyncFormFooterRow />
          </>
        )}
      </div>
      {/* Out of the form, which is replaced as its settings load */}
      <DeleteSyncDialog ref={deleteDialogRef} sync={sync} />
    </SyncFormFooterStart.Provider>
  )
}
