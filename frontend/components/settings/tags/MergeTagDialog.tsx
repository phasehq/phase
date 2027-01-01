import { forwardRef, useId, useImperativeHandle, useRef, useState } from 'react'
import { useMutation } from '@apollo/client'
import { FaCodeMerge } from 'react-icons/fa6'
import { toast } from 'react-toastify'
import { SecretTagType } from '@/apollo/graphql'
import { AgentSelect } from '@/components/agents/AgentSelect'
import { Alert } from '@/components/common/Alert'
import { Button } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import { Tag, TagDot } from '@/components/environments/Tag'
import { MergeSecretTagsOp } from '@/graphql/mutations/tags/mergeSecretTags.gql'
import { GetSecretTags } from '@/graphql/queries/secrets/getSecretTags.gql'
import { GetSecretTagsWithUsage } from '@/graphql/queries/secrets/getSecretTagsWithUsage.gql'
import { plural } from '@/utils/copy'

export type MergeTagDialogHandle = {
  /** Opens the dialog, with the tag to merge into already chosen when given */
  open: (target?: SecretTagType) => void
}

/** Merges one tag into another: its secrets take the other tag, and it is deleted */
export const MergeTagDialog = forwardRef<
  MergeTagDialogHandle,
  { tag: SecretTagType; tags: SecretTagType[]; orgId: string }
>(function MergeTagDialog({ tag, tags, orgId }, ref) {
  const dialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  const presetTargetId = useRef<string | null>(null)
  const [targetId, setTargetId] = useState<string | null>(null)
  const targetSelectId = useId()

  const [mergeTags, { loading }] = useMutation(MergeSecretTagsOp)

  useImperativeHandle(ref, () => ({
    open: (preset) => {
      presetTargetId.current = preset?.id ?? null
      dialogRef.current?.openModal()
    },
  }))

  const handleOpen = () => {
    setTargetId(presetTargetId.current)
    presetTargetId.current = null
  }

  const others = tags.filter(({ id }) => id !== tag.id)
  const target = others.find(({ id }) => id === targetId) ?? null
  const secretCount = tag.secretCount ?? 0

  const handleMerge = async () => {
    if (!target) return
    try {
      await mergeTags({
        variables: { sourceTagIds: [tag.id], targetTagId: target.id },
        refetchQueries: [
          { query: GetSecretTagsWithUsage, variables: { orgId } },
          { query: GetSecretTags, variables: { orgId } },
        ],
        awaitRefetchQueries: true,
      })
      toast.success(`Merged ${tag.name} into ${target.name}`)
      dialogRef.current?.closeModal()
    } catch {
      // The Apollo error link shows what went wrong
    }
  }

  return (
    <GenericDialog
      ref={dialogRef}
      title={`Merge tag ${tag.name} into another`}
      dialogTitle={
        <h3 className="text-sm font-medium leading-6 text-zinc-800 dark:text-zinc-200">
          Merge tag
        </h3>
      }
      size="sm"
      buttonVariant="secondary"
      buttonContent="Merge"
      buttonProps={{ icon: FaCodeMerge, disabled: others.length === 0 }}
      onOpen={handleOpen}
    >
      <div className="space-y-4 pt-4">
        <div className="flex items-center gap-2 text-sm text-neutral-500">
          Merge
          <Tag tag={tag} />
          into
        </div>

        <div className="space-y-2">
          <label htmlFor={targetSelectId} className="block text-xs text-neutral-500">
            Tag to keep
          </label>
          <AgentSelect
            id={targetSelectId}
            value={targetId ?? ''}
            onChange={setTargetId}
            placeholder="Choose a tag"
            options={others.map((option) => ({
              value: option.id,
              label: option.name,
              icon: <TagDot tag={option} />,
              detail: (
                <span className="text-2xs font-normal text-neutral-500">
                  {plural(option.secretCount ?? 0, 'secret')}
                </span>
              ),
            }))}
          />
        </div>

        {target && (
          <Alert variant="warning" size="sm" icon>
            <div>
              {secretCount > 0 ? (
                <>
                  {plural(secretCount, 'secret')} tagged &quot;{tag.name}&quot; will be tagged
                  &quot;{target.name}&quot; instead.
                </>
              ) : (
                <>No secrets have the tag &quot;{tag.name}&quot;.</>
              )}{' '}
              &quot;{tag.name}&quot; will then be deleted. This can&apos;t be undone.
            </div>
          </Alert>
        )}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={() => dialogRef.current?.closeModal()}>
            Cancel
          </Button>
          <Button
            variant="warning"
            icon={FaCodeMerge}
            isLoading={loading}
            disabled={!target}
            onClick={handleMerge}
          >
            Merge tags
          </Button>
        </div>
      </div>
    </GenericDialog>
  )
})
