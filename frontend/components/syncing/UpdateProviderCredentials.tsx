import { ProviderCredentialsType } from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import { useContext, useEffect, useRef, useState } from 'react'
import { FaCheck } from 'react-icons/fa'
import GetServerKey from '@/graphql/queries/syncing/getServerKey.gql'

import UpdateProviderCreds from '@/graphql/mutations/syncing/updateProviderCreds.gql'
import ValidateRotationCredentials from '@/graphql/mutations/syncing/validateRotationCredentials.gql'
import { useMutation, useQuery } from '@apollo/client'
import { toast } from 'react-toastify'
import { Alert } from '@/components/common/Alert'
import { Input } from '@/components/common/Input'
import { encryptProviderCredentials, isCredentialSecret } from '@/utils/syncing/general'
import { organisationContext } from '@/contexts/organisationContext'
import { userCanOnCredential } from '@/utils/integrationCredentials'
import { ProviderIcon } from './ProviderIcon'
import { AWSExternalIdDetails } from './AWS/AWSExternalIdDetails'
import { AWSRegionPicker } from './AWS/AWSRegionPicker'
import { DatadogSitePicker } from './Datadog/DatadogSitePicker'
import { DeleteProviderCredentialDialog } from './DeleteProviderCredentialDialog'
import { GCPWorkloadIdentityDetails } from './GCP/GCPWorkloadIdentityDetails'
import { isEqual, omit, union } from 'lodash'

interface CredentialState {
  [key: string]: string
}

type SavedCredentialState = {
  name: string
  credentials: CredentialState
}

// The fields an Agent Connection's hosts are derived from, as the backend derives them.
const AGENT_ENDPOINT_FIELDS: Record<string, { fields: string[]; where: string }> = {
  postgres: { fields: ['host', 'port', 'database'], where: 'the new host, port and database' },
  github: { fields: ['api_url'], where: 'the new API URL' },
  gitlab: { fields: ['gitlab_host'], where: 'the new GitLab host' },
}

const credentialLabel = (key: string) => key.replace(/_/g, ' ').toUpperCase()

const parseCredentialState = (credentials?: string | null): CredentialState =>
  JSON.parse(credentials || '{}') ?? {}

export const UpdateProviderCredentials = (props: {
  credential: ProviderCredentialsType
  onChanged?: () => void | Promise<unknown>
}) => {
  const { credential } = props

  const { activeOrganisation: organisation } = useContext(organisationContext)

  const { data } = useQuery(GetServerKey)
  const [updateCredentials, { loading: updateIsPending }] = useMutation(UpdateProviderCreds)
  const [validateRotationCreds] = useMutation(ValidateRotationCredentials)
  const [name, setName] = useState<string>(credential.name)
  // Holds non-sensitive values plus any sealed value typed here. Sealed values
  // are write-only: the server only says which ones are stored. Both are
  // withheld (null) without IntegrationCredentials read.
  const [credentials, setCredentials] = useState<CredentialState>(() =>
    parseCredentialState(credential.credentials)
  )
  const [savedCredential, setSavedCredential] = useState<SavedCredentialState>(() => ({
    name: credential.name,
    credentials: parseCredentialState(credential.credentials),
  }))
  const [storedSealedKeys, setStoredSealedKeys] = useState<string[]>(
    credential.sealedCredentials ?? []
  )
  const latestRevision = useRef(String(credential.revision))
  const [sealedExternalId, setSealedExternalId] = useState<string | null>(null)

  const [validating, setValidating] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)

  const ROTATION_PROVIDER_IDS = ['litellm', 'openai']
  const provider = credential.provider
  const credentialKeys = (provider?.expectedCredentials ?? []).concat(
    provider?.optionalCredentials ?? []
  )
  const sealedKeys = credentialKeys.filter((key) =>
    isCredentialSecret(key, provider?.nonSensitiveCredentials ?? [])
  )
  // Moving an endpoint means re-entering the sealed values the server holds
  const movedEndpoints = (provider?.endpointCredentials ?? []).filter(
    (key) => (credentials[key] ?? '') !== (savedCredential.credentials[key] ?? '')
  )
  const credentialsUpdated =
    !isEqual(credentials, savedCredential.credentials) ||
    name !== savedCredential.name ||
    !!sealedExternalId
  // Agent Connections of these providers take their hosts from these fields, so saving moves them
  const agentConnectionCount = credential.agentConnectionCount ?? 0
  const agentEndpoint = provider?.id ? AGENT_ENDPOINT_FIELDS[provider.id] : undefined
  const movesAgentConnections =
    !!agentEndpoint &&
    agentConnectionCount > 0 &&
    agentEndpoint.fields.some(
      (key) => (credentials[key] ?? '') !== (savedCredential.credentials[key] ?? '')
    )

  useEffect(() => {
    latestRevision.current = String(credential.revision)
  }, [credential.id, credential.revision])

  const handleCredentialChange = (key: string, value: string) => {
    setValidationError(null)
    // A blank sealed field keeps the stored value, so it is not an edit
    setCredentials(
      sealedKeys.includes(key) && !value ? omit(credentials, key) : { ...credentials, [key]: value }
    )
  }

  const handleNameChange = (newName: string) => {
    setName(newName)
  }

  const handleSaveUpdatedCredentials = async () => {
    setValidationError(null)
    try {
      const encryptedCredentials = JSON.stringify({
        ...(await encryptProviderCredentials(
          credential.provider!,
          credentials,
          data.serverPublicKey
        )),
        ...(sealedExternalId && { sealed_external_id: sealedExternalId }),
      })

      // Only re-entered secrets can be validated; kept ones never reach the browser
      if (
        ROTATION_PROVIDER_IDS.includes(provider?.id ?? '') &&
        sealedKeys.some((key) => credentials[key])
      ) {
        setValidating(true)
        try {
          const { data: validationData } = await validateRotationCreds({
            variables: {
              organisationId: organisation!.id,
              providerId: provider!.id,
              credentials: encryptedCredentials,
            },
          })
          const result = validationData?.validateRotationCredentials
          if (!result?.valid) {
            setValidationError(
              result?.error || 'The provider rejected these credentials. Verify the key is correct.'
            )
            return
          }
        } catch (err) {
          setValidationError('Could not reach the provider to validate credentials.')
          return
        } finally {
          setValidating(false)
        }
      }

      const result = await updateCredentials({
        variables: {
          credentialId: credential.id,
          expectedRevision: latestRevision.current,
          name,
          credentials: encryptedCredentials,
        },
      })
      const updatedRevision = result.data?.updateProviderCredentials?.credential?.revision
      if (!updatedRevision) {
        setValidationError(
          'The updated credential revision was not returned. Refresh and try again.'
        )
        return
      }
      latestRevision.current = String(updatedRevision)
      // Saved sealed values are write-only from here on
      const visibleCredentials = omit(credentials, sealedKeys)
      const savedSealedKeys = sealedKeys.filter((key) => credentials[key])
      setStoredSealedKeys(union(storedSealedKeys, savedSealedKeys))
      setCredentials(visibleCredentials)
      setSavedCredential({ name, credentials: visibleCredentials })
      setSealedExternalId(null)
      await props.onChanged?.()
      toast.success('Saved credentials')
    } catch (error) {
      setValidationError(
        error instanceof Error && error.message
          ? error.message
          : 'Could not save credentials. Try again.'
      )
    }
  }

  const permissions = organisation?.role?.permissions
  // Null if Phase can't read what is stored. Saving reads it too, so deleting is
  // all that can be done here.
  const isUnreadable = !credential.credentials || !credential.sealedCredentials
  const allowEdit = !isUnreadable && userCanOnCredential(permissions, 'update', credential)
  const allowDelete = userCanOnCredential(permissions, 'delete', credential)

  return (
    <div className="space-y-4 w-full pt-4">
      <div className="text-black dark:text-white font-semibold text-xl flex justify-between">
        <div className="flex items-center gap-2">
          {' '}
          <ProviderIcon providerId={credential.provider?.id!} /> {credential.provider?.name}{' '}
          Credentials
        </div>
      </div>

      <Input
        required
        value={name}
        setValue={(value) => handleNameChange(value)}
        label="Name"
        readOnly={!allowEdit}
        disabled={!allowEdit}
      />

      {isUnreadable && (
        <Alert variant="warning" icon size="sm">
          Phase can&apos;t read the stored values. Delete this credential and add it again.
        </Alert>
      )}

      {/* Render all expected and optional credential fields (except region and
          the Datadog site, which get dedicated pickers) */}
      {credentialKeys
        .filter(
          (field) =>
            field !== 'region' &&
            !(provider?.id === 'datadog' && field === 'site') &&
            !(provider?.id === 'aws_assume_role' && field === 'external_id') &&
            provider?.id !== 'gcp'
        )
        .map((credentialKey: string) => {
          const isRequired = provider?.expectedCredentials.includes(credentialKey) ?? false
          const isOptional = provider?.optionalCredentials?.includes(credentialKey) ?? false
          const isSealed = sealedKeys.includes(credentialKey)
          const isStored = isSealed && storedSealedKeys.includes(credentialKey)
          const mustReenter = isStored && movedEndpoints.length > 0

          return (
            <Input
              key={credentialKey}
              value={credentials[credentialKey] || ''}
              setValue={(value) => handleCredentialChange(credentialKey, value)}
              label={`${credentialLabel(credentialKey)}${isOptional ? ' (Optional)' : ''}`}
              placeholder={
                mustReenter
                  ? `Re-enter to change ${movedEndpoints.map(credentialLabel).join(', ')}`
                  : isStored
                    ? '•'.repeat(40)
                    : undefined
              }
              required={isRequired || mustReenter}
              secret={isSealed}
              sealed={isStored}
              readOnly={!allowEdit}
              disabled={!allowEdit}
            />
          )
        })}

      {credential.provider?.id === 'aws_assume_role' && credential.credentials && (
        <AWSExternalIdDetails
          externalId={credentials['external_id']}
          allowEdit={allowEdit}
          pending={!!sealedExternalId}
          onGenerated={setSealedExternalId}
        />
      )}
      {(credential.provider?.id === 'aws' || credential.provider?.id === 'aws_assume_role') && (
        <AWSRegionPicker
          value={credentials['region']}
          onChange={(region) => handleCredentialChange('region', region)}
          disabled={!allowEdit}
        />
      )}
      {/* Google Cloud: only the provider name is editable; Phase minted the rest */}
      {credential.provider?.id === 'gcp' && credential.credentials && (
        <>
          <Input
            value={credentials['workload_identity_provider'] || ''}
            setValue={(value) => handleCredentialChange('workload_identity_provider', value)}
            label="WORKLOAD IDENTITY PROVIDER"
            required
            readOnly={!allowEdit}
            disabled={!allowEdit}
          />
          <GCPWorkloadIdentityDetails credentials={credentials} />
        </>
      )}
      {credential.provider?.id === 'datadog' && (
        <DatadogSitePicker
          value={credentials['site']}
          onChange={(site) => handleCredentialChange('site', site)}
          disabled={!allowEdit}
        />
      )}
      {movesAgentConnections && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-2xs text-amber-700 dark:text-amber-300">
          {agentConnectionCount === 1
            ? '1 Agent Connection uses this credential. Saving moves it'
            : `${agentConnectionCount} Agent Connections use this credential. Saving moves them`}{' '}
          to {agentEndpoint?.where}, and Agents using {agentConnectionCount === 1 ? 'it' : 'them'}{' '}
          have to be restarted.
        </div>
      )}
      {validationError && (
        <div
          className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-2xs text-red-600 dark:text-red-300"
          role="alert"
        >
          {validationError}
        </div>
      )}
      <div className="flex justify-between pt-6">
        <div>
          {allowDelete && (
            <DeleteProviderCredentialDialog
              credential={credential}
              orgId={organisation!.id}
              onDeleted={props.onChanged}
            />
          )}
        </div>
        {allowEdit && (
          <Button
            disabled={!credentialsUpdated || validating || updateIsPending}
            variant="primary"
            icon={FaCheck}
            onClick={handleSaveUpdatedCredentials}
            isLoading={validating || updateIsPending}
          >
            {validating ? 'Validating…' : updateIsPending ? 'Saving…' : 'Save'}
          </Button>
        )}
      </div>
    </div>
  )
}
