import { FormEvent, useRef, useState } from 'react'
import { useMutation } from '@apollo/client'
import { FaCheck, FaEdit } from 'react-icons/fa'
import { FaCodeMerge } from 'react-icons/fa6'
import { toast } from 'react-toastify'
import { SecretTagType } from '@/apollo/graphql'
import { Alert } from '@/components/common/Alert'
import { Button } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import { UpdateSecretTagOp } from '@/graphql/mutations/tags/updateSecretTag.gql'
import { GetSecretTags } from '@/graphql/queries/secrets/getSecretTags.gql'
import { GetSecretTagsWithUsage } from '@/graphql/queries/secrets/getSecretTagsWithUsage.gql'
import { cleanTagName, findTagNamed, tagNameError } from '@/utils/tags'
import { TagFields } from './TagFields'

export const EditTagDialog = (props: {
  tag: SecretTagType
  tags: SecretTagType[]
  orgId: string
  /** Offered when the new name is another tag's: merge this tag into that one instead */
  onMergeInto?: (target: SecretTagType) => void
}) => {
  const { tag, tags, orgId, onMergeInto } = props

  const dialogRef = useRef<{ closeModal: () => void }>(null)
  const [name, setName] = useState(tag.name)
  const [color, setColor] = useState(tag.color)

  const [updateTag, { loading }] = useMutation(UpdateSecretTagOp)

  const cleanName = cleanTagName(name)
  const renamed = cleanName !== tag.name
  const recolored = color !== tag.color
  const taken = findTagNamed(tags, name, tag.id)
  const nameError = tagNameError(name)
  const inUse = (tag.secretCount ?? 0) > 0

  const reset = () => {
    setName(tag.name)
    setColor(tag.color)
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    try {
      await updateTag({
        variables: {
          tagId: tag.id,
          name: renamed ? cleanName : undefined,
          color: recolored ? color : undefined,
        },
        refetchQueries: [
          { query: GetSecretTagsWithUsage, variables: { orgId } },
          { query: GetSecretTags, variables: { orgId } },
        ],
        awaitRefetchQueries: true,
      })
      toast.success(`Updated tag ${cleanName}`)
      dialogRef.current?.closeModal()
    } catch {
      // The Apollo error link shows what went wrong
    }
  }

  const handleMergeInstead = () => {
    if (!taken) return
    dialogRef.current?.closeModal()
    onMergeInto?.(taken)
  }

  return (
    <GenericDialog
      ref={dialogRef}
      title={`Edit tag ${tag.name}`}
      dialogTitle={
        <h3 className="text-sm font-medium leading-6 text-zinc-800 dark:text-zinc-200">Edit tag</h3>
      }
      size="sm"
      buttonVariant="secondary"
      buttonContent="Edit"
      buttonProps={{ icon: FaEdit }}
      onOpen={reset}
    >
      <form className="space-y-4 pt-4" onSubmit={handleSubmit}>
        <TagFields name={name} setName={setName} color={color} setColor={setColor} />

        {nameError && (
          <Alert variant="warning" size="sm" icon>
            {nameError}
          </Alert>
        )}

        {taken && (
          <Alert variant="warning" size="sm" icon>
            <div className="space-y-1">
              <p>A tag named &quot;{taken.name}&quot; already exists.</p>
              {onMergeInto && (
                <Button
                  type="button"
                  variant="textWarning"
                  icon={FaCodeMerge}
                  onClick={handleMergeInstead}
                >
                  Merge &quot;{tag.name}&quot; into it instead
                </Button>
              )}
            </div>
          </Alert>
        )}

        {renamed && !taken && !nameError && cleanName && inUse && (
          <Alert variant="info" size="sm" icon>
            Secrets keep this tag under its new name. CLI and API requests that filter by &quot;
            {tag.name}&quot; need to use the new name.
          </Alert>
        )}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={() => dialogRef.current?.closeModal()}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            icon={FaCheck}
            isLoading={loading}
            disabled={!cleanName || !!nameError || !!taken || (!renamed && !recolored)}
          >
            Save
          </Button>
        </div>
      </form>
    </GenericDialog>
  )
}
