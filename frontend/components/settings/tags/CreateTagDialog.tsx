import { FormEvent, useRef, useState } from 'react'
import { useMutation } from '@apollo/client'
import { FaPlus } from 'react-icons/fa'
import { toast } from 'react-toastify'
import { SecretTagType } from '@/apollo/graphql'
import { Alert } from '@/components/common/Alert'
import { Button } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import { CreateNewSecretTag } from '@/graphql/mutations/environments/createSecretTag.gql'
import { GetSecretTags } from '@/graphql/queries/secrets/getSecretTags.gql'
import { GetSecretTagsWithUsage } from '@/graphql/queries/secrets/getSecretTagsWithUsage.gql'
import { cleanTagName, findTagNamed, randomTagColor, tagNameError } from '@/utils/tags'
import { TagFields } from './TagFields'

export const CreateTagDialog = (props: { orgId: string; tags: SecretTagType[] }) => {
  const { orgId, tags } = props

  const dialogRef = useRef<{ closeModal: () => void }>(null)
  const [name, setName] = useState('')
  const [color, setColor] = useState(randomTagColor)

  const [createTag, { loading }] = useMutation(CreateNewSecretTag)

  const cleanName = cleanTagName(name)
  const taken = findTagNamed(tags, name)
  const error = tagNameError(name) ?? (taken ? `A tag named "${taken.name}" already exists.` : null)

  const reset = () => {
    setName('')
    setColor(randomTagColor())
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    try {
      await createTag({
        variables: { orgId, name: cleanName, color },
        refetchQueries: [
          { query: GetSecretTagsWithUsage, variables: { orgId } },
          { query: GetSecretTags, variables: { orgId } },
        ],
        awaitRefetchQueries: true,
      })
      toast.success(`Created tag ${cleanName}`)
      dialogRef.current?.closeModal()
    } catch {
      // The Apollo error link shows what went wrong
    }
  }

  return (
    <GenericDialog
      ref={dialogRef}
      title="Create a tag"
      size="sm"
      buttonVariant="primary"
      buttonContent="New tag"
      buttonProps={{ icon: FaPlus }}
      onOpen={reset}
    >
      <form className="space-y-4 pt-4" onSubmit={handleSubmit}>
        <TagFields name={name} setName={setName} color={color} setColor={setColor} />
        {error && (
          <Alert variant="warning" size="sm" icon>
            {error}
          </Alert>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={() => dialogRef.current?.closeModal()}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            icon={FaPlus}
            isLoading={loading}
            disabled={!cleanName || !!error}
          >
            Create tag
          </Button>
        </div>
      </form>
    </GenericDialog>
  )
}
