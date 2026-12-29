import GetAwsSecrets from '@/graphql/queries/syncing/aws/getSecrets.gql'
import CreateNewAWSSecretsSync from '@/graphql/mutations/syncing/aws/CreateAwsSecretsSync.gql'
import { useLazyQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import { AwsSecretType, EnvironmentType, ProviderCredentialsType } from '@/apollo/graphql'
import { toast } from 'react-toastify'
import { organisationContext } from '@/contexts/organisationContext'
import { ProviderCredentialPicker } from '../ProviderCredentialPicker'
import type { SyncFormProps } from '../SyncForm'
import {
  SyncCombobox,
  SyncCredentialBar,
  SyncFlowDivider,
  SyncFormFooter,
  SyncFormLoading,
  SyncFormSection,
  SyncPills,
  SyncSourceFields,
  SyncTextField,
} from '../SyncFormParts'
import {
  FRESH_LOOKUP,
  isUnchanged,
  storedOptions,
  SyncSettings,
  useOpenOnSettings,
  useSaveSync,
  useSyncSource,
} from '../useSyncForm'

type SecretChoice = 'new' | 'existing'

const SECRET_CHOICES: { value: SecretChoice; label: string }[] = [
  { value: 'new', label: 'Create new' },
  { value: 'existing', label: 'Use existing' },
]

const defaultSecretName = (env: EnvironmentType) =>
  `${env.app.name.replace(/ /g, '-')}/${env.name}`.toLowerCase()

export const CreateAWSSecretsSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewAWSSecretsSync,
    closeModal,
  })

  const [getAwsSecrets, { loading }] = useLazyQuery(GetAwsSecrets, FRESH_LOOKUP)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [awsSecrets, setAwsSecrets] = useState<AwsSecretType[]>([])
  // When editing, unset until the check shows whether the sync's secret exists yet
  const [secretChoice, setSecretChoice] = useState<SecretChoice | null>(sync ? null : 'new')
  const [awsSecret, setAwsSecret] = useState<AwsSecretType | null>(null)
  // Null while the name follows the environment
  const [customSecretName, setCustomSecretName] = useState<string | null>(
    stored.secret_name ?? null
  )
  const [kmsKeyId, setKmsKeyId] = useState<string>(stored.kms_id ?? '')

  const newSecretName = customSecretName ?? (source.env ? defaultSecretName(source.env) : '')

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select credentials to use for this sync')
      return
    }
    const { data } = await getAwsSecrets({ variables: { credentialId: credential.id } })
    const secrets: AwsSecretType[] | undefined = data?.awsSecrets?.filter(
      (secret: AwsSecretType | null) => secret?.name
    )
    if (!secrets) return

    // Keep what's chosen, or the sync's secret, wherever these credentials can see it
    const name = awsSecret ? awsSecret.name : stored.secret_name
    const existing = secrets.find((secret) => secret.name === name) ?? null

    setAwsSecrets(secrets)
    setAwsSecret(existing)
    // A secret the sync creates is only listed once it has run
    setSecretChoice((choice) => choice ?? (existing ? 'existing' : 'new'))
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const secretName = secretChoice === 'existing' ? awsSecret?.name : newSecretName.trim()

  const settings: SyncSettings = [
    [secretName, stored.secret_name],
    [kmsKeyId.trim(), stored.kms_id ?? ''],
  ]

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (!secretName) {
      toast.error(
        secretChoice === 'existing'
          ? 'Please select an AWS Secret to use for this sync!'
          : 'Please enter a name for the new AWS Secret'
      )
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          secretName,
          kmsId: kmsKeyId.trim() || null,
        },
        settings
      )
    }
  }

  if (opening) return <SyncFormLoading />

  const unchanged = isUnchanged(sync, source, credential, settings)

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {!credentialsValid ? (
        <ProviderCredentialPicker
          credential={credential}
          setCredential={setCredential}
          orgId={organisation!.id}
          providerFilter="aws"
          setDefault={!sync}
          disabled={loading}
        />
      ) : (
        <>
          <SyncCredentialBar credential={credential} onChange={() => setCredentialsValid(false)} />

          <SyncSourceFields appId={appId} source={source} />

          <SyncFlowDivider />

          <SyncFormSection title="Destination">
            <SyncPills
              label="Secret"
              value={secretChoice}
              onChange={setSecretChoice}
              options={SECRET_CHOICES}
              required
            />
            <div className="grid gap-4 sm:grid-cols-2">
              {secretChoice === 'existing' ? (
                <SyncCombobox
                  label="Existing secret"
                  items={awsSecrets}
                  value={awsSecret}
                  onChange={setAwsSecret}
                  itemKey={(secret) => secret.arn ?? secret.name ?? ''}
                  itemLabel={(secret) => secret.name ?? ''}
                  itemDetail={(secret) => secret.arn}
                />
              ) : (
                <SyncTextField
                  label="New secret name"
                  value={newSecretName}
                  onChange={setCustomSecretName}
                  required
                />
              )}
              <SyncTextField
                label="KMS key ARN"
                value={kmsKeyId}
                onChange={setKmsKeyId}
                placeholder="arn:aws:kms:…"
                hint="Encrypt secrets with AWS KMS CMK (Customer Managed Key)"
              />
            </div>
          </SyncFormSection>
        </>
      )}

      <SyncFormFooter
        onSettings={credentialsValid}
        editing={Boolean(sync)}
        unchanged={unchanged}
        loading={loading || saving}
      />
    </form>
  )
}
