import { EnvironmentSyncType } from '@/apollo/graphql'
import DeleteSync from '@/graphql/mutations/syncing/deleteSync.gql'
import GetAppSyncStatus from '@/graphql/queries/syncing/getAppSyncStatus.gql'
import { forwardRef, useImperativeHandle, useRef, useState } from 'react'
import { FaTrashAlt } from 'react-icons/fa'
import { Button } from '../common/Button'
import GenericDialog from '../common/GenericDialog'
import { useMutation } from '@apollo/client'

export type DeleteSyncDialogHandle = { openModal: () => void }

export const DeleteSyncDialog = forwardRef<DeleteSyncDialogHandle, { sync: EnvironmentSyncType }>(
  function DeleteSyncDialog({ sync }, ref) {
    const dialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
    useImperativeHandle(ref, () => ({ openModal: () => dialogRef.current?.openModal() }))
    const [deleteLoading, setDeleteLoading] = useState(false)

    const [deleteSync] = useMutation(DeleteSync)

    const handleDelete = async () => {
      setDeleteLoading(true)
      try {
        await deleteSync({
          variables: { syncId: sync.id },
          refetchQueries: [
            {
              query: GetAppSyncStatus,
              variables: { appId: sync.environment.app.id },
            },
          ],
          // Out of every list at once: an organisation's is otherwise only read again on a timer
          update: (cache) => {
            cache.evict({ id: cache.identify(sync) })
            cache.gc()
          },
        })
      } catch {
        // The error is shown where every request's is; the sync is still here to delete
        setDeleteLoading(false)
      }
    }

    return (
      <GenericDialog ref={dialogRef} title="Delete sync" size="sm">
        <div className="space-y-4 pt-2">
          <p className="text-sm text-neutral-500">
            Phase will stop sending the secrets in{' '}
            <span className="font-medium text-zinc-900 dark:text-zinc-100">
              {sync.environment.name}
            </span>{' '}
            to {sync.serviceInfo?.name}. Secrets already there are left as they are.
          </p>
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="secondary"
              type="button"
              onClick={() => dialogRef.current?.closeModal()}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              icon={FaTrashAlt}
              onClick={handleDelete}
              isLoading={deleteLoading}
            >
              Delete
            </Button>
          </div>
        </div>
      </GenericDialog>
    )
  }
)
