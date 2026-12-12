import TestNomadAuth from '@/graphql/queries/syncing/nomad/testAuth.gql'
import CreateNewNomadSync from '@/graphql/mutations/syncing/nomad/createNomadSync.gql'
import { useLazyQuery } from '@apollo/client'
import { FormEvent, useContext, useEffect, useId, useState } from 'react'
import { EnvironmentType, ProviderCredentialsType } from '@/apollo/graphql'
import { toast } from 'react-toastify'
import { organisationContext } from '@/contexts/organisationContext'
import { Input } from '@/components/common/Input'
import { ProviderCredentialPicker } from '../ProviderCredentialPicker'
import type { SyncFormProps } from '../SyncForm'
import {
  Required,
  SYNC_LABEL,
  SyncCredentialBar,
  SyncFlowDivider,
  SyncFormFooter,
  SyncFormLoading,
  SyncFormSection,
  SyncSourceFields,
} from '../SyncFormParts'
import { storedOptions, useOpenOnSettings, useSaveSync, useSyncSource } from '../useSyncForm'

const DEFAULT_NAMESPACE = 'default'

const defaultNomadPath = (env: EnvironmentType) =>
  `${env.app.name.replace(/ /g, '-')}/${env.name}`.toLowerCase()

const TextField = (props: {
  label: string
  value: string
  setValue: (value: string) => void
  required?: boolean
  placeholder?: string
}) => {
  const { label, required, ...inputProps } = props
  const id = useId()

  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className={SYNC_LABEL}>
        {label}
        {required && <Required />}
      </label>
      <Input id={id} required={required} autoComplete="off" spellCheck={false} {...inputProps} />
    </div>
  )
}

export const CreateNomadSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewNomadSync,
    closeModal,
  })

  const [testNomadAuth, { loading }] = useLazyQuery(TestNomadAuth, {
    // Each check tests the credentials again, and shows its own error
    fetchPolicy: 'network-only',
    context: { suppressGlobalErrorToast: true },
  })

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [nomadPath, setNomadPath] = useState<string>(stored.path ?? '')
  const [nomadNamespace, setNomadNamespace] = useState<string>(
    stored.namespace ?? DEFAULT_NAMESPACE
  )
  // The path follows the environment until it's edited; a sync keeps its own
  const [pathIsCustom, setPathIsCustom] = useState(Boolean(sync))

  useEffect(() => {
    if (source.env && !pathIsCustom) setNomadPath(defaultNomadPath(source.env))
  }, [source.env, pathIsCustom])

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select a credential to use for this sync')
      return
    }
    const { data, error } = await testNomadAuth({ variables: { credentialId: credential.id } })
    if (error || !data?.testNomadCreds) {
      toast.error(error?.message ?? 'Failed to connect to HashiCorp Nomad. Check your credentials.')
      return
    }
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const handleUpdatePath = (value: string) => {
    setNomadPath(value)
    setPathIsCustom(true)
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else {
      await save({
        envId: source.env.id,
        path: source.path,
        credentialId: credential.id,
        nomadPath,
        nomadNamespace,
      })
    }
  }

  if (opening) return <SyncFormLoading />

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {!credentialsValid ? (
        <ProviderCredentialPicker
          credential={credential}
          setCredential={setCredential}
          orgId={organisation!.id}
          providerFilter="hashicorp_nomad"
          setDefault={!sync}
        />
      ) : (
        <>
          <SyncCredentialBar credential={credential} onChange={() => setCredentialsValid(false)} />

          <SyncSourceFields appId={appId} source={source} />

          <SyncFlowDivider />

          <SyncFormSection title="Destination">
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField
                label="Variable path"
                value={nomadPath}
                setValue={handleUpdatePath}
                required
              />
              <TextField
                label="Namespace"
                value={nomadNamespace}
                setValue={setNomadNamespace}
                placeholder={DEFAULT_NAMESPACE}
              />
            </div>
          </SyncFormSection>
        </>
      )}

      <SyncFormFooter
        onSettings={credentialsValid}
        editing={Boolean(sync)}
        loading={loading || saving}
      />
    </form>
  )
}
