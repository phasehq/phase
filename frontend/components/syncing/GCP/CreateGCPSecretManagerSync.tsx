import GetGcpSecretManagerSecrets from '@/graphql/queries/syncing/gcp/getGcpSecrets.gql'
import GetSavedCredential from '@/graphql/queries/syncing/getSavedCredential.gql'
import CreateNewGcpSecretManagerSync from '@/graphql/mutations/syncing/gcp/createGcpSecretManagerSync.gql'
import { useLazyQuery, useQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import { FaExternalLinkAlt } from 'react-icons/fa'
import { toast } from 'react-toastify'
import { EnvironmentType, GcpSecretType, ProviderCredentialsType } from '@/apollo/graphql'
import { Alert } from '@/components/common/Alert'
import { Checkbox } from '@/components/common/Checkbox'
import { organisationContext } from '@/contexts/organisationContext'
import {
  GCP_GLOBAL_LOCATION,
  GCP_PREFIX_REGEX,
  GCP_PROJECT_ID_REGEX,
  GCP_SECRET_ID_REGEX,
  gcpKmsGrantScript,
  kmsKeyNameError,
  parseWorkloadIdentityProvider,
} from '@/utils/syncing/gcp'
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
import { GCPLocationPicker } from './GCPLocationPicker'
import { GCPScriptBlock } from './GCPScriptTabs'

const sanitizeSecretName = (name: string) =>
  name.replace(/[^A-Za-z0-9_-]/g, '-').replace(/-{2,}/g, '-')

const defaultSecretName = (env: EnvironmentType) =>
  sanitizeSecretName(`${env.app.name}-${env.name}`).toLowerCase()

// The project holding the credential's pool, where the setup script granted Secret Manager
// access. Secret Manager takes the number as a project ID, so it's the default destination.
const credentialProject = (credential?: ProviderCredentialsType | null) => {
  let values: Record<string, string> = {}
  try {
    values = credential?.credentials ? JSON.parse(credential.credentials) : {}
  } catch {}
  return (
    parseWorkloadIdentityProvider(values['workload_identity_provider'] ?? '')?.projectNumber ?? ''
  )
}

type SyncMode = 'individual' | 'blob'
type SecretChoice = 'new' | 'existing'

const SYNC_MODES: { value: SyncMode; label: string }[] = [
  { value: 'individual', label: 'One secret per key' },
  { value: 'blob', label: 'Single JSON secret' },
]

const SECRET_CHOICES: { value: SecretChoice; label: string }[] = [
  { value: 'new', label: 'Create new' },
  { value: 'existing', label: 'Overwrite existing' },
]

const EXAMPLE_KEY = 'DATABASE_URL'

export const CreateGCPSecretManagerSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewGcpSecretManagerSync,
    closeModal,
  })

  const [getGcpSecrets, { loading }] = useLazyQuery(GetGcpSecretManagerSecrets, {
    // Each check reaches the project again, and shows its error inline
    fetchPolicy: 'network-only',
    context: { suppressGlobalErrorToast: true },
  })

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  // The picker's list omits values, so fetch the selected credential's own
  const { data: credentialData } = useQuery(GetSavedCredential, {
    variables: { credentialId: credential?.id },
    skip: !credential?.id,
  })
  // The project typed here or the sync's own; until one is, the credential's
  const [customProjectId, setCustomProjectId] = useState<string | null>(stored.project_id ?? null)
  const projectId =
    customProjectId ??
    credentialProject(
      credentialData?.providerCredential?.id === credential?.id
        ? credentialData?.providerCredential
        : null
    )
  const [location, setLocation] = useState<string>(stored.location ?? GCP_GLOBAL_LOCATION)
  const [accessError, setAccessError] = useState<string | null>(null)
  const [gcpSecrets, setGcpSecrets] = useState<GcpSecretType[]>([])
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [syncMode, setSyncMode] = useState<SyncMode>(stored.sync_mode ?? 'individual')
  const [prefix, setPrefix] = useState<string>(stored.prefix ?? '')
  // When editing, unset until the check shows whether the sync's secret exists yet
  const [secretChoice, setSecretChoice] = useState<SecretChoice | null>(sync ? null : 'new')
  // Null while the name follows the environment
  const [customSecretName, setCustomSecretName] = useState<string | null>(
    stored.secret_name ?? null
  )
  const [existingSecret, setExistingSecret] = useState<GcpSecretType | null>(null)
  const [kmsKeyName, setKmsKeyName] = useState<string>(stored.kms_key_name ?? '')
  const [consentGiven, setConsentGiven] = useState(false)

  const newSecretName = customSecretName ?? (source.env ? defaultSecretName(source.env) : '')
  const secretName = secretChoice === 'existing' ? existingSecret?.name ?? '' : newSecretName
  const projectIdIsValid = GCP_PROJECT_ID_REGEX.test(projectId.trim())
  const kmsError = kmsKeyNameError(kmsKeyName.trim(), location)

  const handleCredentialChange = (next: ProviderCredentialsType) => {
    // A new sync starts at each credential's project; an existing one keeps its own
    if (!sync) setCustomProjectId(null)
    setCredential(next)
    setAccessError(null)
  }

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select credentials to use for this sync')
      return
    }
    if (!projectIdIsValid) {
      toast.error('Use the project ID (e.g. my-project) or project number')
      return
    }

    setAccessError(null)
    const { data, error } = await getGcpSecrets({
      variables: { credentialId: credential.id, projectId: projectId.trim(), location },
    })
    if (error || !data) {
      setAccessError(error?.message ?? 'Could not reach GCP Secret Manager.')
      return
    }
    const secrets: GcpSecretType[] = (data.gcpSecretManagerSecrets ?? []).filter(
      (secret: GcpSecretType | null) => secret?.name
    )

    // Keep what's chosen, or the sync's secret, wherever this project and location have it
    const name = existingSecret ? existingSecret.name : stored.secret_name
    const existing = secrets.find((secret) => secret.name === name) ?? null

    setGcpSecrets(secrets)
    setExistingSecret(existing)
    // A secret the sync creates is only listed once it has run
    setSecretChoice((choice) => choice ?? (existing ? 'existing' : 'new'))
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const changeConnection = () => {
    setCredentialsValid(false)
    // The next project or location may not have the same secrets
    setConsentGiven(false)
  }

  const handleSyncModeChange = (mode: SyncMode) => {
    setSyncMode(mode)
    // The acknowledgement depends on the mode
    setConsentGiven(false)
  }

  const settings: SyncSettings = [
    [projectId.trim(), stored.project_id],
    [location, stored.location ?? GCP_GLOBAL_LOCATION],
    [syncMode, stored.sync_mode ?? 'individual'],
    syncMode === 'blob' ? [secretName, stored.secret_name] : [prefix.trim(), stored.prefix ?? ''],
    [kmsKeyName.trim(), stored.kms_key_name ?? ''],
  ]
  const asksConsent = consentNeeded(sync, credential, settings)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (syncMode === 'blob' && !GCP_SECRET_ID_REGEX.test(secretName)) {
      toast.error('Choose a secret name: letters, numbers, hyphens and underscores only')
    } else if (syncMode === 'individual' && !GCP_PREFIX_REGEX.test(prefix.trim())) {
      toast.error('The prefix can only contain letters, numbers, hyphens and underscores')
    } else if (kmsError) {
      toast.error(kmsError)
    } else if (asksConsent && !consentGiven) {
      toast.error('Please confirm that you understand what this sync will change')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          projectId: projectId.trim(),
          location,
          syncMode,
          secretName: syncMode === 'blob' ? secretName : null,
          prefix: syncMode === 'individual' ? prefix.trim() : null,
          kmsKeyName: kmsKeyName.trim() || null,
        },
        settings
      )
    }
  }

  if (opening) return <SyncFormLoading />

  const unchanged = isUnchanged(sync, source, credential, settings)

  const consentPoints =
    syncMode === 'individual'
      ? [
          'Phase will overwrite GCP secrets with the same names and manage them from then on',
          "Phase will disable the secrets it manages when they're deleted in Phase",
          'Only the current and previous versions of each secret are kept',
        ]
      : ['Phase will overwrite this GCP secret', 'Only its current and previous versions are kept']

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {!credentialsValid ? (
        <>
          <ProviderCredentialPicker
            credential={credential}
            setCredential={handleCredentialChange}
            orgId={organisation!.id}
            providerFilter="gcp"
            setDefault={!sync}
            disabled={loading}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <SyncTextField
              label="Project"
              value={projectId}
              onChange={(value) => {
                setCustomProjectId(value)
                setAccessError(null)
              }}
              placeholder="my-project"
              required
              disabled={loading}
              hint="Defaults to the project that holds this credential's Workload Identity pool."
              error={
                projectId &&
                !projectIdIsValid &&
                'Use the project ID (e.g. my-project) or project number.'
              }
            />
            <GCPLocationPicker
              value={location}
              disabled={loading}
              onChange={(value) => {
                setLocation(value)
                setAccessError(null)
              }}
            />
          </div>

          {accessError && (
            <Alert variant="danger" icon size="sm">
              <div className="text-xs">{accessError}</div>
            </Alert>
          )}
        </>
      ) : (
        <>
          <SyncCredentialBar credential={credential} onChange={changeConnection} />

          <SyncSourceFields appId={appId} source={source} />

          <SyncFlowDivider />

          <SyncFormSection title="Destination">
            <SyncDestinationBar
              fields={[
                { label: 'Project', value: projectId.trim() },
                { label: 'Location', value: location },
              ]}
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
                  ? 'Each Phase secret becomes its own GCP secret, named after its key.'
                  : 'All Phase secrets are synced as one JSON object to a single GCP secret.'}
              </p>
            </div>

            {syncMode === 'individual' ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <SyncTextField
                  label="Name prefix"
                  value={prefix}
                  onChange={setPrefix}
                  placeholder="PROD_"
                  maxLength={64}
                  hint={
                    <>
                      {EXAMPLE_KEY} →{' '}
                      <code>
                        {prefix.trim() || 'PROD_'}
                        {EXAMPLE_KEY}
                      </code>
                    </>
                  }
                  error={
                    !GCP_PREFIX_REGEX.test(prefix.trim()) &&
                    'Only letters, numbers, hyphens and underscores are allowed.'
                  }
                />
              </div>
            ) : (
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
                    items={gcpSecrets}
                    value={existingSecret}
                    onChange={setExistingSecret}
                    itemKey={(secret) => secret.name ?? ''}
                    itemLabel={(secret) => secret.name ?? ''}
                    itemBadge={(secret) =>
                      secret.managedByPhase ? (
                        <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-2xs font-medium text-emerald-700 dark:text-emerald-300">
                          Phase
                        </span>
                      ) : null
                    }
                  />
                ) : (
                  <SyncTextField
                    label="New secret name"
                    value={newSecretName}
                    onChange={setCustomSecretName}
                    required
                    maxLength={255}
                    error={
                      newSecretName &&
                      !GCP_SECRET_ID_REGEX.test(newSecretName) &&
                      'Only letters, numbers, hyphens and underscores are allowed.'
                    }
                  />
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <SyncTextField
                label="Customer-managed encryption key"
                value={kmsKeyName}
                onChange={setKmsKeyName}
                placeholder={`projects/my-project/locations/${location}/keyRings/my-ring/cryptoKeys/my-key`}
                hint={
                  !kmsKeyName.trim() &&
                  'Leave empty to use Google-managed keys for secret encryption.'
                }
                error={kmsError}
              />
              {!kmsError && kmsKeyName.trim() && (
                <>
                  <div className="overflow-hidden rounded-lg border border-neutral-500/40">
                    <GCPScriptBlock
                      script={gcpKmsGrantScript({ project: projectId, kmsKeyName })}
                    />
                  </div>
                  <p className="text-xs text-neutral-500">
                    Run this in{' '}
                    <a
                      href="https://shell.cloud.google.com/?show=terminal"
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-emerald-500"
                    >
                      Cloud Shell <FaExternalLinkAlt className="text-2xs" />
                    </a>{' '}
                    or any terminal where gcloud can manage the key, before you{' '}
                    {sync ? 'save' : 'create the sync'}. Secret Manager encrypts through the
                    project&apos;s service agent, so the agent needs access to the key; Phase
                    doesn&apos;t. It&apos;s safe to run again.
                  </p>
                </>
              )}
            </div>
          </SyncFormSection>

          {asksConsent && (
            <Alert variant="warning" size="sm">
              <label className="flex cursor-pointer items-start gap-2">
                {/* As tall as a line of text, to center the box on the first */}
                <span className="flex h-6 shrink-0 items-center">
                  <Checkbox checked={consentGiven} onChange={setConsentGiven} size="sm" />
                </span>
                <span className="block space-y-1">
                  <span className="block">
                    I understand that:
                    <Required />
                  </span>
                  {consentPoints.map((point) => (
                    <span key={point} className="flex gap-2 pl-1">
                      <span aria-hidden>•</span>
                      {point}
                    </span>
                  ))}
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
