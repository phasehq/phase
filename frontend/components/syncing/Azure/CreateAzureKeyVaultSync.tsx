import GetAzureKeyVaultSecrets from '@/graphql/queries/syncing/azure/getKeyVaultSecrets.gql'
import CreateNewAzureKeyVaultSync from '@/graphql/mutations/syncing/azure/createAzureKeyVaultSync.gql'
import { useLazyQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import { AzureKeyVaultSecretType, EnvironmentType, ProviderCredentialsType } from '@/apollo/graphql'
import { toast } from 'react-toastify'
import { organisationContext } from '@/contexts/organisationContext'
import { Alert } from '@/components/common/Alert'
import { Checkbox } from '@/components/common/Checkbox'
import { ProviderCredentialPicker } from '../ProviderCredentialPicker'
import type { SyncFormProps } from '../SyncForm'
import {
  Required,
  SyncCombobox,
  SyncCredentialBar,
  SyncDestinationBar,
  SyncFlowDivider,
  SyncFormFooter,
  SyncFormLoading,
  SyncFormSection,
  SyncPills,
  SyncSourceFields,
  SyncTextField,
} from '../SyncFormParts'
import {
  consentNeeded,
  isUnchanged,
  storedOptions,
  SyncSettings,
  useOpenOnSettings,
  useSaveSync,
  useSyncSource,
} from '../useSyncForm'

const AZ_KV_SECRET_NAME_REGEX = /^[a-zA-Z0-9-]+$/

const sanitizeSecretName = (name: string) =>
  name.replace(/[^a-zA-Z0-9-]/g, '-').replace(/-{2,}/g, '-')

const defaultSecretName = (env: EnvironmentType) =>
  sanitizeSecretName(`${env.app.name}-${env.name}`).toLowerCase()

type SyncMode = 'individual' | 'blob'
type SecretChoice = 'new' | 'existing'

const SYNC_MODES: { value: SyncMode; label: string }[] = [
  { value: 'individual', label: 'Individual secrets' },
  { value: 'blob', label: 'JSON blob' },
]

const SECRET_CHOICES: { value: SecretChoice; label: string }[] = [
  { value: 'new', label: 'Create new' },
  { value: 'existing', label: 'Overwrite existing' },
]

const secretDetail = (secret: AzureKeyVaultSecretType) =>
  [
    secret.updatedOn && `Updated ${new Date(secret.updatedOn).toLocaleDateString()}`,
    secret.contentType,
  ]
    .filter(Boolean)
    .join(' · ') || null

export const CreateAzureKeyVaultSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewAzureKeyVaultSync,
    closeModal,
  })

  const [getAzureKvSecrets, { loading }] = useLazyQuery(GetAzureKeyVaultSecrets, {
    // Each check reaches the vault again, and shows its own error
    fetchPolicy: 'network-only',
    context: { suppressGlobalErrorToast: true },
  })

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [vaultUri, setVaultUri] = useState<string>(stored.vault_uri ?? '')
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [kvSecrets, setKvSecrets] = useState<AzureKeyVaultSecretType[]>([])
  const [syncMode, setSyncMode] = useState<SyncMode>(stored.sync_mode ?? 'individual')
  // When editing, unset until the check shows whether the sync's secret exists yet
  const [secretChoice, setSecretChoice] = useState<SecretChoice | null>(sync ? null : 'new')
  const [kvSecret, setKvSecret] = useState<AzureKeyVaultSecretType | null>(null)
  // Null while the name follows the environment
  const [customSecretName, setCustomSecretName] = useState<string | null>(
    stored.secret_name ?? null
  )
  const [consentGiven, setConsentGiven] = useState(false)

  const newSecretName = customSecretName ?? (source.env ? defaultSecretName(source.env) : '')

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select credentials to use for this sync')
      return
    }
    if (!vaultUri.trim()) {
      toast.error('Please enter a Vault URI')
      return
    }

    const { data, error } = await getAzureKvSecrets({
      variables: { credentialId: credential.id, vaultUri: vaultUri.trim() },
    })
    if (error || !data) {
      toast.error(
        error?.message ??
          'Failed to connect to Azure Key Vault. Check your credentials and Vault URI.'
      )
      return
    }
    const secrets: AzureKeyVaultSecretType[] = (data.azureKvSecrets ?? []).filter(
      (secret: AzureKeyVaultSecretType | null) => secret?.name
    )

    // Keep what's chosen, or the sync's secret, wherever this vault has it
    const name = kvSecret ? kvSecret.name : stored.secret_name
    const existing = secrets.find((secret) => secret.name === name) ?? null

    setKvSecrets(secrets)
    setKvSecret(existing)
    // A secret the sync creates is only listed once it has run
    setSecretChoice((choice) => choice ?? (existing ? 'existing' : 'new'))
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const changeConnection = () => {
    setCredentialsValid(false)
    // The vault may change, so ask again
    setConsentGiven(false)
  }

  const handleSyncModeChange = (mode: SyncMode) => {
    setSyncMode(mode)
    // The acknowledgement depends on the mode
    setConsentGiven(false)
  }

  const secretName = secretChoice === 'existing' ? kvSecret?.name ?? '' : newSecretName

  const settings: SyncSettings = [
    [vaultUri.trim().replace(/\/+$/, ''), stored.vault_uri],
    [syncMode, stored.sync_mode ?? 'individual'],
    [syncMode === 'blob' ? secretName : null, stored.secret_name],
  ]
  const asksConsent = consentNeeded(sync, credential, settings)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (syncMode === 'blob' && !secretName) {
      toast.error('Please select or enter a secret name for blob mode')
    } else if (
      syncMode === 'blob' &&
      secretChoice !== 'existing' &&
      !AZ_KV_SECRET_NAME_REGEX.test(secretName)
    ) {
      toast.error('Secret name can only contain alphanumeric characters and hyphens')
    } else if (asksConsent && !consentGiven) {
      toast.error('Please confirm that you understand what this sync will change')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          vaultUri: vaultUri.trim(),
          syncMode,
          secretName: syncMode === 'blob' ? secretName : null,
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
        <>
          <ProviderCredentialPicker
            credential={credential}
            setCredential={setCredential}
            orgId={organisation!.id}
            providerFilter="azure"
            setDefault={!sync}
            disabled={loading}
          />
          <SyncTextField
            label="Vault URI"
            value={vaultUri}
            onChange={setVaultUri}
            placeholder="https://myvault.vault.azure.net"
            required
            disabled={loading}
          />
        </>
      ) : (
        <>
          <SyncCredentialBar credential={credential} onChange={changeConnection} />

          <SyncSourceFields appId={appId} source={source} />

          <SyncFlowDivider />

          <SyncFormSection title="Destination">
            <SyncDestinationBar
              fields={[{ label: 'Vault', value: vaultUri.trim() }]}
              onChange={changeConnection}
            />
            <div className="space-y-1.5">
              <SyncPills
                label="Secret mapping"
                value={syncMode}
                onChange={handleSyncModeChange}
                options={SYNC_MODES}
                required
              />
              <p className="text-xs text-neutral-500">
                {syncMode === 'individual'
                  ? 'Each Phase secret will be synced as a separate secret in Azure Key Vault. Underscores (_) in secret names are replaced with hyphens (-).'
                  : 'All Phase secrets will be synced as a single JSON blob to one Azure Key Vault secret.'}
              </p>
            </div>
            {syncMode === 'blob' && (
              <div className="grid gap-4 sm:grid-cols-2">
                <SyncPills
                  label="Secret"
                  value={secretChoice}
                  onChange={setSecretChoice}
                  options={SECRET_CHOICES}
                  required
                />
                {secretChoice === 'existing' ? (
                  <SyncCombobox
                    label="Existing secret"
                    items={kvSecrets}
                    value={kvSecret}
                    onChange={setKvSecret}
                    itemKey={(secret) => secret.name ?? ''}
                    itemLabel={(secret) => secret.name ?? ''}
                    itemDetail={secretDetail}
                  />
                ) : (
                  <SyncTextField
                    label="New secret name"
                    value={newSecretName}
                    onChange={setCustomSecretName}
                    required
                    error={
                      newSecretName &&
                      !AZ_KV_SECRET_NAME_REGEX.test(newSecretName) &&
                      'Only alphanumeric characters and hyphens are allowed.'
                    }
                  />
                )}
              </div>
            )}
          </SyncFormSection>

          {asksConsent && (
            <Alert variant="warning" size="sm">
              <label className="flex cursor-pointer items-start gap-2">
                {/* As tall as a line of text, to center the box on the first */}
                <span className="flex h-6 shrink-0 items-center">
                  <Checkbox checked={consentGiven} onChange={setConsentGiven} size="sm" />
                </span>
                <span>
                  I understand that secrets in the destination that are not in Phase will be{' '}
                  {syncMode === 'individual' ? 'disabled' : 'overwritten'}.
                  <Required />
                </span>
              </label>
            </Alert>
          )}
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
