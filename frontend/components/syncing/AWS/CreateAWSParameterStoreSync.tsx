import GetAwsParameterStoreAccess from '@/graphql/queries/syncing/aws/getParameterStoreAccess.gql'
import GetAppSyncStatus from '@/graphql/queries/syncing/getAppSyncStatus.gql'
import GetAppEnvironments from '@/graphql/queries/secrets/getAppEnvironments.gql'
import GetSavedCredential from '@/graphql/queries/syncing/getSavedCredential.gql'
import CreateNewAwsParameterStoreSync from '@/graphql/mutations/syncing/aws/createAwsParameterStoreSync.gql'
import { useLazyQuery, useMutation, useQuery } from '@apollo/client'
import { Fragment, useContext, useEffect, useState } from 'react'
import { RadioGroup } from '@headlessui/react'
import clsx from 'clsx'
import { FaAngleDoubleDown, FaCircle, FaDotCircle } from 'react-icons/fa'
import { LiaAws } from 'react-icons/lia'
import { toast } from 'react-toastify'
import { EnvironmentType, ProviderCredentialsType } from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import { Input } from '@/components/common/Input'
import { Alert } from '@/components/common/Alert'
import { Checkbox } from '@/components/common/Checkbox'
import { organisationContext } from '@/contexts/organisationContext'
import {
  AWS_PARAMETER_STORE,
  awsAddPolicyScript,
  awsIntegrationPolicy,
  awsKmsKeyError,
  awsParameterPathError,
  defaultAwsParameterPath,
  normalizeAwsParameterPath,
} from '@/utils/syncing/aws'
import { ProviderCredentialPicker } from '../ProviderCredentialPicker'
import { SyncPathInput } from '@/components/syncing/SyncPathInput'
import { AWSRegionPicker } from './AWSRegionPicker'
import { GCPScriptBlock } from '../GCP/GCPScriptTabs'

const DEFAULT_REGION = 'us-east-1'

const credentialValues = (credential?: ProviderCredentialsType | null): Record<string, string> => {
  try {
    return credential?.credentials ? JSON.parse(credential.credentials) : {}
  } catch {
    return {}
  }
}

const Choice = (props: { selected: boolean; onClick: () => void; children: React.ReactNode }) => (
  <div
    role="button"
    onClick={props.onClick}
    className={clsx(
      'flex items-center gap-2 py-1 px-2 cursor-pointer hover:border-zinc-300 dark:hover:border-zinc-700 border border-zinc-200 dark:border-zinc-800 rounded-full text-zinc-900 dark:text-zinc-100',
      props.selected ? 'bg-zinc-200 dark:bg-zinc-700' : 'bg-zinc-100 dark:bg-zinc-800'
    )}
  >
    {props.selected ? <FaDotCircle className="text-emerald-500" /> : <FaCircle />}
    <span>{props.children}</span>
  </div>
)

export const CreateAWSParameterStoreSync = (props: { appId: string; closeModal: () => void }) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const { appId, closeModal } = props

  const { data: appEnvsData } = useQuery(GetAppEnvironments, { variables: { appId } })
  const [checkAccess, { loading }] = useLazyQuery(GetAwsParameterStoreAccess, {
    fetchPolicy: 'network-only',
  })
  const [createSync, { loading: creating }] = useMutation(CreateNewAwsParameterStoreSync)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(null)
  // The picker's list omits values, so fetch the selected credential's own.
  const { data: credentialData } = useQuery(GetSavedCredential, {
    variables: { credentialId: credential?.id },
    skip: !credential?.id,
  })
  const savedValues = credentialValues(
    credentialData?.providerCredential?.id === credential?.id
      ? credentialData?.providerCredential
      : null
  )
  // The region picked here; until one is, the credential's own region.
  const [pickedRegion, setPickedRegion] = useState<string | null>(null)
  const region = pickedRegion ?? savedValues['region'] ?? DEFAULT_REGION
  const [accessError, setAccessError] = useState<string | null>(null)
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [phaseEnv, setPhaseEnv] = useState<EnvironmentType | null>(null)
  const [path, setPath] = useState('/')
  const [parameterPath, setParameterPath] = useState('')
  const [parameterPathIsCustom, setParameterPathIsCustom] = useState(false)
  const [configAsString, setConfigAsString] = useState(false)
  const [kmsKeyId, setKmsKeyId] = useState('')
  const [consentGiven, setConsentGiven] = useState(false)

  useEffect(() => {
    if (appEnvsData?.appEnvironments.length > 0) setPhaseEnv(appEnvsData.appEnvironments[0])
  }, [appEnvsData])

  useEffect(() => {
    if (phaseEnv && !parameterPathIsCustom)
      setParameterPath(defaultAwsParameterPath(phaseEnv.app.name, phaseEnv.name))
  }, [phaseEnv, parameterPathIsCustom])

  const selectCredential = (cred: ProviderCredentialsType | null) => {
    setCredential(cred)
    setPickedRegion(null)
    setAccessError(null)
  }

  const pathError = awsParameterPathError(parameterPath.trim())
  const kmsError = awsKmsKeyError(kmsKeyId.trim(), region)
  const roleArn = savedValues['role_arn']
  const addPolicyScript = roleArn ? awsAddPolicyScript(roleArn, AWS_PARAMETER_STORE) : null

  const handleSubmit = async (e: { preventDefault: () => void }) => {
    e.preventDefault()
    if (loading || creating) return

    if (!credentialsValid) {
      if (!credential) {
        toast.error('Please select credentials to use for this sync')
        return
      }
      setAccessError(null)
      const { error } = await checkAccess({ variables: { credentialId: credential.id, region } })
      if (error) {
        setAccessError(error.message)
        return
      }
      setCredentialsValid(true)
      return
    }

    if (pathError || kmsError) {
      toast.error(pathError || kmsError)
      return
    }

    try {
      await createSync({
        variables: {
          envId: phaseEnv?.id,
          path,
          credentialId: credential!.id,
          region,
          parameterPath: normalizeAwsParameterPath(parameterPath.trim()),
          kmsKeyId: kmsKeyId.trim() || null,
          configAsString,
        },
        refetchQueries: [{ query: GetAppSyncStatus, variables: { appId } }],
      })
      toast.success('Created new Sync!')
      closeModal()
    } catch (error: any) {
      toast.error(error.message ?? 'Failed to create sync')
    }
  }

  const exampleKey = 'DATABASE_URL'

  return (
    <div className="space-y-6">
      <div>
        <div className="text-sm font-semibold text-black dark:text-white flex items-center gap-2">
          <LiaAws className="text-[#FF9900]" />
          AWS Parameter Store
        </div>
        <div className="text-neutral-500 text-2xs">
          Sync an environment with AWS Systems Manager Parameter Store.
        </div>
      </div>

      <form onSubmit={handleSubmit}>
        {!credentialsValid && (
          <div className="space-y-4">
            <div className="font-medium text-black dark:text-white">
              Step 1: Choose credentials and a region
            </div>
            <ProviderCredentialPicker
              credential={credential}
              setCredential={selectCredential}
              orgId={organisation!.id}
              providerFilter="aws"
              setDefault={true}
            />
            <AWSRegionPicker
              // The picker reads its value once: drawn again when the credential's region arrives.
              key={`${credential?.id}:${savedValues['region'] ?? ''}`}
              value={region}
              onChange={(value) => {
                setPickedRegion(value)
                setAccessError(null)
              }}
            />

            {accessError && (
              <div className="space-y-2">
                <Alert variant="danger" icon size="sm">
                  <div className="text-xs">{accessError}</div>
                </Alert>
                <p className="text-neutral-500 text-xs">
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
          </div>
        )}

        {credentialsValid && (
          <div className="space-y-6">
            <div className="space-y-4">
              <RadioGroup value={phaseEnv} onChange={setPhaseEnv}>
                <RadioGroup.Label as={Fragment}>
                  <label className="block text-neutral-500 text-sm mb-2">Phase Environment</label>
                </RadioGroup.Label>
                <div className="flex flex-wrap items-center gap-2">
                  {appEnvsData.appEnvironments.map((env: EnvironmentType) => (
                    <RadioGroup.Option key={env.id} value={env} as={Fragment}>
                      {({ active, checked }) => (
                        <div
                          className={clsx(
                            'flex items-center gap-2 py-1 px-2 cursor-pointer bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 rounded-full capitalize text-zinc-900 dark:text-zinc-100',
                            active && 'border-zinc-300 dark:border-zinc-700',
                            checked && 'bg-zinc-200 dark:bg-zinc-700'
                          )}
                        >
                          {checked ? <FaDotCircle className="text-emerald-500" /> : <FaCircle />}
                          <span>{env.name}</span>
                        </div>
                      )}
                    </RadioGroup.Option>
                  ))}
                </div>
              </RadioGroup>

              <SyncPathInput appId={appId} env={phaseEnv} path={path} setPath={setPath} />
            </div>

            <div className="flex justify-between items-center gap-4 py-4">
              <div className="border-b border-neutral-500/40 w-full"></div>
              <FaAngleDoubleDown className="shrink-0 text-neutral-500 text-xl" />
              <div className="border-b border-neutral-500/40 w-full"></div>
            </div>

            <div className="space-y-4">
              <div className="flex items-baseline justify-between gap-4">
                <div className="font-medium text-black dark:text-white">Parameters</div>
                <code className="text-2xs text-neutral-500">{region}</code>
              </div>

              <div className="space-y-2">
                <div className="text-sm text-neutral-500">
                  Each Phase secret becomes its own parameter under this path, named after its key.
                </div>
                <Input
                  value={parameterPath}
                  setValue={(value) => {
                    setParameterPath(value)
                    setParameterPathIsCustom(true)
                  }}
                  label="Parameter path"
                  placeholder="/my-service/production"
                  required
                  maxLength={512}
                />
                {pathError ? (
                  <p className="text-red-500 text-xs">{pathError}</p>
                ) : (
                  <p className="text-neutral-500 text-2xs">
                    {exampleKey} →{' '}
                    <code>
                      {normalizeAwsParameterPath(parameterPath.trim())}/{exampleKey}
                    </code>
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-4">
                  <Choice selected={!configAsString} onClick={() => setConfigAsString(false)}>
                    SecureString for everything
                  </Choice>
                  <Choice selected={configAsString} onClick={() => setConfigAsString(true)}>
                    Match each secret&apos;s type
                  </Choice>
                </div>
                <p className="text-neutral-500 text-2xs">
                  {configAsString
                    ? 'Config secrets become String parameters. Secret and Sealed secrets become SecureString parameters.'
                    : 'Every secret becomes a SecureString parameter, encrypted with AWS KMS.'}
                </p>
              </div>

              <div className="space-y-2">
                <Input
                  value={kmsKeyId}
                  setValue={setKmsKeyId}
                  label="KMS key for SecureString parameters (optional)"
                  placeholder="alias/my-key, key ID or key ARN"
                  maxLength={2048}
                />
                {kmsError ? (
                  <p className="text-red-500 text-xs">{kmsError}</p>
                ) : (
                  <p className="text-neutral-500 text-2xs">
                    Leave empty to use the AWS managed key (aws/ssm) for new parameters and keep
                    existing parameters on their current key. A customer managed key must be in{' '}
                    {region}, and its key policy must let these credentials use it.
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        {credentialsValid && (
          <div className="pt-8">
            <Alert variant="info" size="sm">
              <label className="flex items-start gap-2 cursor-pointer">
                <span className="flex h-6 items-center shrink-0">
                  <Checkbox size="sm" checked={consentGiven} onChange={setConsentGiven} />
                </span>
                <span className="block space-y-1">
                  <span className="block">
                    I understand that:<span className="text-red-500 ml-0.5">*</span>
                  </span>
                  {[
                    'Phase will overwrite parameters with the same names under this path and manage them from then on',
                    "Phase will delete the parameters it created when they're deleted in Phase, and stop managing the ones it took over",
                  ].map((point) => (
                    <span key={point} className="flex gap-2 pl-1">
                      <span aria-hidden="true">•</span>
                      {point}
                    </span>
                  ))}
                </span>
              </label>
            </Alert>
          </div>
        )}

        <div className="flex items-center justify-between pt-8">
          <div>
            {credentialsValid && (
              <Button
                variant="secondary"
                type="button"
                onClick={() => {
                  setCredentialsValid(false)
                  setConsentGiven(false)
                }}
              >
                Back
              </Button>
            )}
          </div>
          <Button
            isLoading={loading || creating}
            variant="primary"
            type="submit"
            disabled={credentialsValid ? !consentGiven || !!pathError || !!kmsError : !credential}
          >
            {credentialsValid ? 'Create' : 'Next'}
          </Button>
        </div>
      </form>
    </div>
  )
}
