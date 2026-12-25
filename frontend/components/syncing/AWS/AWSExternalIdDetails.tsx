import GenerateAwsExternalId from '@/graphql/mutations/syncing/aws/generateAwsExternalId.gql'
import { useMutation } from '@apollo/client'
import { useContext, useState } from 'react'
import { FaCopy, FaExclamationTriangle } from 'react-icons/fa'
import { toast } from 'react-toastify'
import { Button } from '@/components/common/Button'
import CopyButton from '@/components/common/CopyButton'
import { Input } from '@/components/common/Input'
import { organisationContext } from '@/contexts/organisationContext'
import { awsTrustPolicy } from '@/utils/syncing/aws'

type GeneratedExternalId = {
  externalId: string
  sealedExternalId: string
  principalArn: string | null
}

export const AWSExternalIdDetails = (props: {
  externalId?: string
  allowEdit: boolean
  pending: boolean
  onGenerated: (sealedExternalId: string) => void
}) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const [generated, setGenerated] = useState<GeneratedExternalId | null>(null)
  const [generate, { loading }] = useMutation(GenerateAwsExternalId)

  const externalId = generated?.externalId ?? props.externalId

  const handleGenerate = async () => {
    try {
      const { data } = await generate({ variables: { organisationId: organisation!.id } })
      const result = data?.generateAwsExternalId?.externalId
      if (!result) return
      setGenerated(result)
      props.onGenerated(result.sealedExternalId)
    } catch (error: any) {
      toast.error(error?.message ?? 'Failed to generate an External ID')
    }
  }

  if (!externalId)
    return (
      <div className="flex items-center gap-2 text-xs text-amber-600 dark:text-amber-400">
        <FaExclamationTriangle className="shrink-0" />
        <span>
          No External ID.
          {props.allowEdit && " Generate one and add it to this role's trust policy."}
        </span>
        {props.allowEdit && (
          <Button type="button" variant="outline" onClick={handleGenerate} isLoading={loading}>
            Generate
          </Button>
        )}
      </div>
    )

  return (
    <div className="space-y-2">
      <div className="flex items-end gap-2">
        <div className="grow">
          <Input value={externalId} setValue={() => {}} label="EXTERNAL ID" readOnly disabled />
        </div>
        <CopyButton value={externalId} buttonVariant="ghost" title="Copy External ID" />
      </div>
      {generated && props.pending && (
        <div className="flex flex-wrap items-center gap-2 text-2xs text-neutral-500">
          <span>
            Add this ID to the role&apos;s trust policy as <code>sts:ExternalId</code>, then save.
          </span>
          {generated.principalArn && (
            <CopyButton
              value={JSON.stringify(
                awsTrustPolicy(generated.principalArn, generated.externalId),
                null,
                2
              )}
              buttonVariant="secondary"
              title="Copy trust policy"
            >
              <span className="flex items-center gap-1 text-2xs">
                <FaCopy /> Copy trust policy
              </span>
            </CopyButton>
          )}
        </div>
      )}
    </div>
  )
}
