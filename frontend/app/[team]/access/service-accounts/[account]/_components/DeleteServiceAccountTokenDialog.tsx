import { FaTrashAlt } from 'react-icons/fa'
import { DeleteServiceAccountTokenOp } from '@/graphql/mutations/service-accounts/deleteServiceAccountToken.gql'
import { GetServiceAccountTokens } from '@/graphql/queries/service-accounts/getServiceAccountTokens.gql'
import { useMutation } from '@apollo/client'
import { toast } from 'react-toastify'
import { useContext, useRef } from 'react'
import { organisationContext } from '@/contexts/organisationContext'
import { ServiceAccountTokenType, ServiceAccountType } from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import { useRouter } from 'next/navigation'
import { userHasPermission } from '@/utils/access/permissions'

export const DeleteServiceAccountTokenDialog = ({
  token,
  serviceAccountId,
  effectivePermissions,
}: {
  token: ServiceAccountTokenType
  serviceAccountId: string
  effectivePermissions?: string | null
}) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)

  const perms = effectivePermissions ?? organisation?.role?.permissions
  const userCanDeleteTokens = userHasPermission(perms, 'ServiceAccountTokens', 'delete')

  const dialogRef = useRef<{ closeModal: () => void }>(null)

  const [deleteToken, { loading, client }] = useMutation(DeleteServiceAccountTokenOp, {
    context: { suppressGlobalErrorToast: true },
  })

  const handleDelete = async () => {
    const tokensQuery = {
      query: GetServiceAccountTokens,
      variables: { orgId: organisation!.id, id: serviceAccountId },
    }
    try {
      await deleteToken({ variables: { id: token.id }, refetchQueries: [tokensQuery] })
      toast.success('Deleted token!')
      dialogRef.current?.closeModal()
    } catch (error: any) {
      toast.error(`Failed to delete token: ${error.message}`)
      // The token may have been deleted elsewhere, so read the list again
      client.query({ ...tokensQuery, fetchPolicy: 'network-only' }).catch(() => undefined)
    }
  }

  if (!userCanDeleteTokens) return <></>

  return (
    <GenericDialog
      title={`Delete ${token.name}`}
      buttonContent={
        <span className="flex items-center gap-1">
          <FaTrashAlt /> Delete
        </span>
      }
      buttonVariant="danger"
      ref={dialogRef}
    >
      <div className="space-y-4">
        <div className="text-neutral-500 text-sm pt-4">
          Are you sure you want to delete this token?
        </div>
        <div className="flex justify-end">
          <Button variant="danger" onClick={handleDelete} icon={FaTrashAlt} isLoading={loading}>
            Delete
          </Button>
        </div>
      </div>
    </GenericDialog>
  )
}
