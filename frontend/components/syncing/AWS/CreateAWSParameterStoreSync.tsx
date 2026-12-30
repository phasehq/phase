import GetAwsParameterStoreAccess from '@/graphql/queries/syncing/aws/getParameterStoreAccess.gql'
import GetSavedCredential from '@/graphql/queries/syncing/getSavedCredential.gql'
import CreateNewAwsParameterStoreSync from '@/graphql/mutations/syncing/aws/createAwsParameterStoreSync.gql'
import { useLazyQuery, useQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import { toast } from 'react-toastify'
import { ProviderCredentialsType } from '@/apollo/graphql'
import { Alert } from '@/components/common/Alert'
import { Checkbox } from '@/components/common/Checkbox'
import { organisationContext } from '@/contexts/organisationContext'
import {
  AWS_PARAMETER_STORE,
  AwsRegion,
  awsAddPolicyScript,
  awsIntegrationPolicy,
  awsKmsKeyError,
  awsParameterPathError,
  awsRegionsWith,
  defaultAwsParameterPath,
  normalizeAwsParameterPath,
} from '@/utils/syncing/aws'
import { GCPScriptBlock } from '../GCP/GCPScriptTabs'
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

const DEFAULT_REGION = 'us-east-1'

const EXAMPLE_KEY = 'DATABASE_URL'

const credentialValues = (credential?: ProviderCredentialsType | null): Record<string, string> => {
  try {
    return credential?.credentials ? JSON.parse(credential.credentials) : {}
  } catch {
    return {}
  }
}

const PARAMETER_TYPES: { value: boolean; label: string }[] = [
  { value: false, label: 'SecureString for everything' },
  { value: true, label: "Match each secret's type" },
]

const CONSENT_POINTS = [
  'Phase will overwrite parameters with the same names under this path and manage them from then on',
  "Phase will delete the parameters it created when they're deleted in Phase, and stop managing the ones it took over",
]

export const CreateAWSParameterStoreSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewAwsParameterStoreSync,
    closeModal,
  })

  const [checkAccess, { loading }] = useLazyQuery(GetAwsParameterStoreAccess, {
    // Each check reaches AWS again, and shows its error inline
    fetchPolicy: 'network-only',
    context: { suppressGlobalErrorToast: true },
  })

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  // The picker's list omits values, so fetch the selected credential's own
  const { data: credentialData, loading: loadingCredential } = useQuery(GetSavedCredential, {
    variables: { credentialId: credential?.id },
    skip: !credential?.id,
  })
  const savedValues = credentialValues(
    credentialData?.providerCredential?.id === credential?.id
      ? credentialData?.providerCredential
      : null
  )
  // The region picked here or the sync's own; until one is, the credential's
  const [pickedRegion, setPickedRegion] = useState<string | null>(stored.region ?? null)
  const region = pickedRegion ?? savedValues['region'] ?? DEFAULT_REGION
  // Checked too soon, it would be the default, and then become the credential's unchecked
  const regionPending = pickedRegion === null && loadingCredential
  const regions = awsRegionsWith(region)
  const [accessError, setAccessError] = useState<string | null>(null)
  const [credentialsValid, setCredentialsValid] = useState(false)

  // Null while the path follows the environment
  const [customParameterPath, setCustomParameterPath] = useState<string | null>(
    stored.parameter_path ?? null
  )
  const [configAsString, setConfigAsString] = useState<boolean>(stored.config_as_string ?? false)
  const [kmsKeyId, setKmsKeyId] = useState<string>(stored.kms_key_id ?? '')
  const [consentGiven, setConsentGiven] = useState(false)

  const parameterPath =
    customParameterPath ??
    (source.env ? defaultAwsParameterPath(source.env.app.name, source.env.name) : '')
  const pathError = awsParameterPathError(parameterPath.trim())
  const kmsError = awsKmsKeyError(kmsKeyId.trim(), region)

  const roleArn = savedValues['role_arn']
  const addPolicyScript = roleArn ? awsAddPolicyScript(roleArn, AWS_PARAMETER_STORE) : null

  const handleCredentialChange = (next: ProviderCredentialsType) => {
    // A new sync starts at each credential's region; an existing one keeps its own
    if (!sync) setPickedRegion(null)
    setCredential(next)
    setAccessError(null)
  }

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select credentials to use for this sync')
      return
    }
    if (regionPending) return

    setAccessError(null)
    const { error } = await checkAccess({ variables: { credentialId: credential.id, region } })
    if (error) {
      setAccessError(error.message)
      return
    }
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const changeConnection = () => {
    setCredentialsValid(false)
    // The next credentials or region may not have the same parameters
    setConsentGiven(false)
  }

  const settings: SyncSettings = [
    [region, stored.region],
    [normalizeAwsParameterPath(parameterPath.trim()), stored.parameter_path],
    [configAsString, stored.config_as_string ?? false],
    [kmsKeyId.trim(), stored.kms_key_id ?? ''],
  ]
  const asksConsent = consentNeeded(sync, credential, settings)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (pathError) {
      toast.error(pathError)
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
          region,
          parameterPath: normalizeAwsParameterPath(parameterPath.trim()),
          kmsKeyId: kmsKeyId.trim() || null,
          configAsString,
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
            setCredential={handleCredentialChange}
            orgId={organisation!.id}
            providerFilter="aws"
            setDefault={!sync}
            disabled={loading}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <SyncCombobox<AwsRegion>
              label="Region"
              items={regions}
              value={regionPending ? null : regions.find((r) => r.region === region) ?? null}
              onChange={(next) => {
                if (!next) return
                setPickedRegion(next.region)
                setAccessError(null)
              }}
              itemKey={(r) => r.region}
              itemLabel={(r) => r.region}
              itemDetail={(r) => r.regionName}
              itemSearch={(r) => r.regionName}
              disabled={loading || regionPending}
            />
          </div>

          {accessError && (
            <div className="space-y-2">
              <Alert variant="danger" icon size="sm">
                <div className="text-xs">{accessError}</div>
              </Alert>
              <p className="text-xs text-neutral-500">
                {addPolicyScript
                  ? 'If the role is missing the Parameter Store permissions, run this in AWS CloudShell, signed in to its account, then try again:'
                  : 'If these credentials are missing the Parameter Store permissions, give them this policy, then try again:'}
              </p>
              <div className="overflow-hidden rounded-lg border border-neutral-500/40">
                <GCPScriptBlock
                  script={
                    addPolicyScript ??
                    JSON.stringify(
                      awsIntegrationPolicy(AWS_PARAMETER_STORE, 'aws', 'YOUR_ACCOUNT_ID'),
                      null,
                      2
                    )
                  }
                />
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <SyncCredentialBar credential={credential} onChange={changeConnection} />

          <SyncSourceFields appId={appId} source={source} />

          <SyncFlowDivider />

          <SyncFormSection title="Destination">
            <SyncDestinationBar
              fields={[{ label: 'Region', value: region }]}
              onChange={changeConnection}
            />

            <SyncTextField
              label="Parameter path"
              value={parameterPath}
              onChange={setCustomParameterPath}
              placeholder="/my-service/production"
              required
              maxLength={512}
              hint={
                <>
                  Each Phase secret becomes its own parameter under this path, named after its key:{' '}
                  {EXAMPLE_KEY} →{' '}
                  <code>
                    {normalizeAwsParameterPath(parameterPath.trim())}/{EXAMPLE_KEY}
                  </code>
                </>
              }
              error={pathError}
            />

            <div className="space-y-1.5">
              <SyncPills
                label="Parameter type"
                value={configAsString}
                onChange={setConfigAsString}
                options={PARAMETER_TYPES}
                required
              />
              <p className="text-xs text-neutral-500">
                {configAsString
                  ? 'Config secrets become String parameters. Secret and Sealed secrets become SecureString parameters.'
                  : 'Every secret becomes a SecureString parameter, encrypted with AWS KMS.'}
              </p>
            </div>

            <SyncTextField
              label="KMS key for SecureString parameters"
              value={kmsKeyId}
              onChange={setKmsKeyId}
              placeholder="alias/my-key, key ID or key ARN"
              maxLength={2048}
              hint={`Leave empty to use the AWS managed key (aws/ssm) for new parameters and keep existing parameters on their current key. A customer managed key must be in ${region}, and its key policy must let these credentials use it.`}
              error={kmsError}
            />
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
                  {CONSENT_POINTS.map((point) => (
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
        loading={loading || saving || regionPending}
      />
    </form>
  )
}
