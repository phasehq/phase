import { useRef } from 'react'
import { useMutation } from '@apollo/client'
import { FaTrashAlt } from 'react-icons/fa'
import { toast } from 'react-toastify'
import { SecretTagType } from '@/apollo/graphql'
import { Alert } from '@/components/common/Alert'
import { Button } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import { Tag } from '@/components/environments/Tag'
import { DeleteSecretTagOp } from '@/graphql/mutations/tags/deleteSecretTag.gql'
import { GetSecretTags } from '@/graphql/queries/secrets/getSecretTags.gql'
import { GetSecretTagsWithUsage } from '@/graphql/queries/secrets/getSecretTagsWithUsage.gql'
import { plural } from '@/utils/copy'
import { tagUsage } from '@/utils/tags'

export const DeleteTagDialog = (props: { tag: SecretTagType; orgId: string }) => {
  const { tag, orgId } = props

  const dialogRef = useRef<{ closeModal: () => void }>(null)
  const [deleteTag, { loading }] = useMutation(DeleteSecretTagOp)

  const usage = tagUsage(tag)

  const handleDelete = async () => {
    try {
      const { data } = await deleteTag({
        variables: { tagId: tag.id },
        refetchQueries: [
          { query: GetSecretTagsWithUsage, variables: { orgId } },
          { query: GetSecretTags, variables: { orgId } },
        ],
        awaitRefetchQueries: true,
      })
      const removedFrom = data?.deleteSecretTag?.secretsUpdated ?? 0
      toast.success(
        removedFrom > 0
          ? `Deleted tag ${tag.name} and removed it from ${plural(removedFrom, 'secret')}`
          : `Deleted tag ${tag.name}`
      )
      dialogRef.current?.closeModal()
    } catch {
      // The Apollo error link shows what went wrong
    }
  }

  return (
    <GenericDialog
      ref={dialogRef}
      title={`Delete tag ${tag.name}`}
      dialogTitle={
        <h3 className="text-sm font-medium leading-6 text-zinc-800 dark:text-zinc-200">
          Delete tag
        </h3>
      }
      size="sm"
      buttonVariant="danger"
      buttonContent="Delete"
      buttonProps={{ icon: FaTrashAlt }}
    >
      <div className="space-y-4 pt-4">
        <div className="flex items-center gap-2 text-sm text-neutral-500">
          Delete
          <Tag tag={tag} />
          from this organisation?
        </div>

        {usage ? (
          <Alert variant="danger" size="sm" icon>
            <div>
              This tag is on {usage}, and will be removed from all of them. Their keys and values
              stay as they are, but CLI and API requests that filter by &quot;{tag.name}&quot; will
              stop matching them. This can&apos;t be undone.
            </div>
          </Alert>
        ) : (
          <p className="text-sm text-neutral-500">No secrets have this tag.</p>
        )}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={() => dialogRef.current?.closeModal()}>
            Cancel
          </Button>
          <Button variant="danger" icon={FaTrashAlt} isLoading={loading} onClick={handleDelete}>
            Delete tag
          </Button>
        </div>
      </div>
    </GenericDialog>
  )
}
