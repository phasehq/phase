'use client'

import { UserTokenType } from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import DeleteUserToken from '@/graphql/mutations/users/deleteUserToken.gql'
import { GetOrganisationMemberDetail } from '@/graphql/queries/users/getOrganisationMemberDetail.gql'
import { useMutation } from '@apollo/client'
import { useRef } from 'react'
import { FaTrashAlt } from 'react-icons/fa'
import { toast } from 'react-toastify'

export const DeleteUserTokenDialog = (props: {
  token: UserTokenType
  memberId: string
  organisationId: string
}) => {
  const { token, memberId, organisationId } = props

  const [deleteToken, { loading, client }] = useMutation(DeleteUserToken, {
    context: { suppressGlobalErrorToast: true },
  })

  const dialogRef = useRef<{ closeModal: () => void }>(null)

  const closeModal = () => dialogRef.current?.closeModal()

  const handleDelete = async () => {
    try {
      await deleteToken({
        variables: { tokenId: token.id },
        // Out of every list at once, so it isn't there to delete again
        update: (cache) => {
          cache.evict({ id: cache.identify(token) })
          cache.gc()
        },
      })
      toast.success(`Token "${token.name}" deleted successfully!`)
      closeModal()
    } catch (error: any) {
      toast.error(`Failed to delete token: ${error.message}`)
      console.error(error)
      // The token may have been deleted elsewhere, so read the list again. In a query of its
      // own: when the page's fails, the error takes the place of the whole page.
      client
        .query({
          query: GetOrganisationMemberDetail,
          variables: { organisationId, id: memberId },
          fetchPolicy: 'network-only',
        })
        .catch(() => undefined)
    }
  }

  return (
    <>
      <GenericDialog
        ref={dialogRef}
        title="Delete personal access token"
        buttonVariant="danger"
        buttonContent={
          <>
            <FaTrashAlt /> Delete
          </>
        }
      >
        <div className="pt-4">
          <p className="text-sm text-neutral-500">
            Are you sure you want to delete the token{' '}
            <span className="font-medium text-black dark:text-white">{token.name}</span>? This
            action cannot be undone.
          </p>
        </div>

        <div className="flex justify-between gap-2">
          <Button variant="secondary" onClick={closeModal} disabled={loading}>
            Cancel
          </Button>
          <Button variant="danger" onClick={handleDelete} icon={FaTrashAlt} isLoading={loading}>
            {loading ? 'Deleting...' : 'Delete Token'}
          </Button>
        </div>
      </GenericDialog>
    </>
  )
}
