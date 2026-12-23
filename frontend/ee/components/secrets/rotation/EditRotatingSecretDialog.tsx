'use client'

import { ProviderCredentialsType, RotatingSecretType, RotationProviderType } from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import { Input } from '@/components/common/Input'
import { ProviderCredentialPicker } from '@/components/syncing/ProviderCredentialPicker'
import { organisationContext } from '@/contexts/organisationContext'
import { GetRotationProviders } from '@/graphql/queries/secrets/rotation/getRotationProviders.gql'
import { UpdateRotatingSecretOP } from '@/graphql/mutations/environments/secrets/rotation/updateRotatingSecret.gql'
import { useMutation, useQuery } from '@apollo/client'
import { humanReadableDurationLong } from '@/utils/time'
import {
  forwardRef,
  useCallback,
  useContext,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'
import { toast } from 'react-toastify'
import { RotationScheduleFields } from './RotationScheduleFields'

type EditRotatingSecretDialogRef = {
  openModal: () => void
  closeModal: () => void
}

interface EditRotatingSecretDialogProps {
  rotatingSecret: RotatingSecretType
  onClose?: () => void
}

export const EditRotatingSecretDialog = forwardRef<
  EditRotatingSecretDialogRef,
  EditRotatingSecretDialogProps
>(({ rotatingSecret, onClose }, ref) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const { data: providersData } = useQuery(GetRotationProviders)
  const rotationProvider = (
    providersData?.rotationProviders as RotationProviderType[] | undefined
  )?.find((p) => p.id === rotatingSecret.provider)
  const providerName = rotationProvider?.name ?? rotatingSecret.provider ?? 'the provider'
  const minInterval = rotationProvider?.minRotationIntervalSeconds ?? 60
  const dialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  useImperativeHandle(ref, () => ({
    openModal: () => dialogRef.current?.openModal(),
    closeModal: () => dialogRef.current?.closeModal(),
  }))

  const [name, setName] = useState(rotatingSecret.name)
  const [description, setDescription] = useState(rotatingSecret.description ?? '')
  const [intervalSeconds, setIntervalSeconds] = useState(
    rotatingSecret.rotationIntervalSeconds ?? 3600
  )
  const [revocationDelaySeconds, setRevocationDelaySeconds] = useState(
    rotatingSecret.revocationDelaySeconds ?? 0
  )
  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    (rotatingSecret.authentication as ProviderCredentialsType | null) ?? null
  )

  // Keep the latest server-side prop accessible to `onOpen` without resyncing
  // state on every re-render — the parent polls every 5s, and a naive
  // `useEffect([rotatingSecret])` would clobber in-progress edits.
  const latestRotatingSecret = useRef(rotatingSecret)
  latestRotatingSecret.current = rotatingSecret

  const resetFormFromServer = () => {
    const rs = latestRotatingSecret.current
    setName(rs.name)
    setDescription(rs.description ?? '')
    setIntervalSeconds(rs.rotationIntervalSeconds ?? 3600)
    setRevocationDelaySeconds(rs.revocationDelaySeconds ?? 0)
    setCredential((rs.authentication as ProviderCredentialsType | null) ?? null)
  }

  const [updateRotatingSecret, { loading: saving }] = useMutation(UpdateRotatingSecretOP)

  const handleCredentialChange = useCallback(
    (cred: ProviderCredentialsType) => setCredential(cred),
    []
  )

  const handleSubmit = async (e?: React.SyntheticEvent) => {
    e?.preventDefault()
    if (intervalSeconds < minInterval) {
      toast.error(`Rotation interval must be at least ${humanReadableDurationLong(minInterval)}`)
      return
    }
    if (revocationDelaySeconds < 0) {
      toast.error('Revocation delay cannot be negative')
      return
    }
    if (revocationDelaySeconds >= intervalSeconds) {
      toast.error('Revocation delay must be less than the rotation interval')
      return
    }
    if (!credential) {
      toast.error('Select service credentials')
      return
    }

    try {
      await updateRotatingSecret({
        variables: {
          rotatingSecretId: rotatingSecret.id,
          name,
          description,
          rotationIntervalSeconds: intervalSeconds,
          revocationDelaySeconds,
          authenticationId: credential.id,
        },
        // By name: the grid's group headers and the Manage dialog's own copy
        refetchQueries: ['GetRotatingSecrets'],
      })
      toast.success('Rotating secret updated')
      dialogRef.current?.closeModal()
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Failed to update rotating secret')
    }
  }

  return (
    <GenericDialog
      ref={dialogRef}
      title="Edit Rotating Secret"
      size="md"
      onOpen={resetFormFromServer}
      onClose={onClose}
    >
      <div className="space-y-4 pt-4 text-sm">
        <Input label="Name" required value={name} setValue={setName} />
        <Input
          label="Description"
          placeholder="Optional"
          value={description}
          setValue={setDescription}
        />

        {organisation && (
          <ProviderCredentialPicker
            credential={credential}
            setCredential={handleCredentialChange}
            orgId={organisation.id}
            providerFilter={
              rotationProvider?.credentialProvider ?? rotatingSecret.provider ?? undefined
            }
          />
        )}

        <RotationScheduleFields
          providerName={providerName}
          minInterval={minInterval}
          intervalSeconds={intervalSeconds}
          setIntervalSeconds={setIntervalSeconds}
          revocationDelaySeconds={revocationDelaySeconds}
          setRevocationDelaySeconds={setRevocationDelaySeconds}
        />

        <div className="text-2xs text-neutral-500">
          To change its {providerName} settings, delete this rotating secret and create a new one.
        </div>

        <div className="flex justify-between gap-2 pt-4">
          <Button variant="secondary" type="button" onClick={() => dialogRef.current?.closeModal()}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="button"
            onClick={() => handleSubmit()}
            isLoading={saving}
          >
            Save changes
          </Button>
        </div>
      </div>
    </GenericDialog>
  )
})

EditRotatingSecretDialog.displayName = 'EditRotatingSecretDialog'
