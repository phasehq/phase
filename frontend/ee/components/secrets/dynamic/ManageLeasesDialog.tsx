import { DynamicSecretLeaseType, DynamicSecretType } from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import { organisationContext } from '@/contexts/organisationContext'
import { GetDynamicSecretLeases } from '@/graphql/queries/secrets/dynamic/getSecretLeases.gql'
import { useLazyQuery } from '@apollo/client'
import {
  forwardRef,
  ReactNode,
  useContext,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'
import { FaAngleDoubleDown, FaAngleDoubleUp, FaCog } from 'react-icons/fa'
import { LeaseCard } from './LeaseCard'
import { FiRefreshCw } from 'react-icons/fi'
import { FaListCheck } from 'react-icons/fa6'
import { CreateLeaseDialog } from './CreateLeaseDialog'
import { EmptyState } from '@/components/common/EmptyState'
import Spinner from '@/components/common/Spinner'

export type ManageLeasesDialogHandle = { openModal: () => void }

export const ManageLeasesDialog = forwardRef<
  ManageLeasesDialogHandle,
  {
    secret: DynamicSecretType
    /** Without its own button, when something else opens it */
    hideButton?: boolean
    /** Where the secret is, when it opens from somewhere that isn't there */
    location?: ReactNode
  }
>(function ManageLeasesDialog({ secret, hideButton, location }, ref) {
  const { activeOrganisation: organisation } = useContext(organisationContext)

  const dialogRef = useRef<{ openModal: () => void; closeModal: () => void; isOpen: boolean }>(null)
  useImperativeHandle(ref, () => ({ openModal: () => dialogRef.current?.openModal() }))

  const [isOpen, setIsOpen] = useState(false)

  // Listen for dialog open/close
  const handleOpen = () => setIsOpen(true)
  const handleClose = () => setIsOpen(false)

  const [fetchLeases, { data, refetch, loading }] = useLazyQuery(GetDynamicSecretLeases, {
    notifyOnNetworkStatusChange: true,
  })

  // Fetch leases when dialog is opened
  useEffect(() => {
    if (isOpen && organisation) {
      fetchLeases({
        variables: { secretId: secret.id, orgId: organisation?.id },
        fetchPolicy: 'cache-and-network',
      })
    }
  }, [isOpen, organisation, fetchLeases, secret.id])

  const handleRefetch = async () =>
    await refetch({ variables: { secretId: secret.id, orgId: organisation?.id } })

  const [viewLimit, setViewLimit] = useState(10)

  const resetViewLimit = () => setViewLimit(10)
  const removeViewLimit = () => setViewLimit(0)

  const leases: DynamicSecretLeaseType[] = data?.dynamicSecrets?.[0]?.leases ?? []

  return (
    <GenericDialog
      ref={dialogRef}
      size="lg"
      buttonVariant="secondary"
      buttonContent={
        !hideButton && (
          <>
            <FaListCheck /> Leases
          </>
        )
      }
      title="View and manage leases"
      onOpen={handleOpen}
      onClose={handleClose}
    >
      <div className="space-y-2">
        <div className="text-neutral-500 text-xs">
          Manage leases for{' '}
          <span className="font-medium text-zinc-900 dark:text-zinc-100">{secret.name}</span>
        </div>
        {location}
        <div className="flex items-center justify-end border-b border-neutral-500/40 pb-1">
          <Button variant="ghost" onClick={handleRefetch} icon={FiRefreshCw} isLoading={loading}>
            Refresh
          </Button>
        </div>

        <div className="divide-y divide-neutral-500/20 max-h-[80vh] overflow-y-auto">
          {leases.slice(0, viewLimit === 0 ? undefined : viewLimit).map((lease) => (
            <LeaseCard key={lease.id} secret={secret} lease={lease} />
          ))}

          {leases.length > 10 && (
            <div className="flex items-center justify-center py-2">
              <Button
                onClick={viewLimit === 0 ? resetViewLimit : removeViewLimit}
                variant="ghost"
                icon={viewLimit === 0 ? FaAngleDoubleUp : FaAngleDoubleDown}
              >
                {viewLimit === 0 ? 'Show less' : 'Show more'}
              </Button>
            </div>
          )}
        </div>

        {leases.length === 0 && loading && (
          <div className="flex items-center justify-center h-48">
            <Spinner size="md" />
          </div>
        )}

        {leases.length === 0 && !loading && (
          <EmptyState
            title="No leases"
            subtitle="There are no leases for this dynamic secret."
            graphic={
              <div className="text-neutral-300 dark:text-neutral-700 text-5xl text-center">
                <FaListCheck />
              </div>
            }
          >
            <CreateLeaseDialog secret={secret} />
          </EmptyState>
        )}
      </div>
    </GenericDialog>
  )
})
