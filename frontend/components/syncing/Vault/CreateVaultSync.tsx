import TestVaultAuth from '@/graphql/queries/syncing/vault/testAuth.gql'
import CreateNewVaultSync from '@/graphql/mutations/syncing/vault/createVaultSync.gql'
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

const DEFAULT_ENGINE = 'phase-console-kv-sync/'

const defaultVaultPath = (env: EnvironmentType) =>
  `${env.app.name.replace(/ /g, '-')}/${env.name}`.toLowerCase()

const TextField = (props: {
  label: string
  value: string
  setValue: (value: string) => void
  required?: boolean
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

export const CreateVaultSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewVaultSync,
    closeModal,
  })

  const [testVaultAuth, { loading }] = useLazyQuery(TestVaultAuth, {
    // Each check tests the credentials again, and shows its own error
    fetchPolicy: 'network-only',
    context: { suppressGlobalErrorToast: true },
  })

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [engine, setEngine] = useState<string>(stored.engine ?? DEFAULT_ENGINE)
  const [vaultPath, setVaultPath] = useState<string>(stored.path ?? '')
  // The path follows the environment until it's edited; a sync keeps its own
  const [pathIsCustom, setPathIsCustom] = useState(Boolean(sync))

  useEffect(() => {
    if (source.env && !pathIsCustom) setVaultPath(defaultVaultPath(source.env))
  }, [source.env, pathIsCustom])

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select a credential to use for this sync')
      return
    }
    const { data, error } = await testVaultAuth({ variables: { credentialId: credential.id } })
    if (error || !data?.testVaultCreds) {
      toast.error(error?.message ?? 'Failed to connect to HashiCorp Vault. Check your credentials.')
      return
    }
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const handleUpdatePath = (value: string) => {
    setVaultPath(value)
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
        engine,
        vaultPath,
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
          providerFilter="hashicorp_vault"
          setDefault={!sync}
        />
      ) : (
        <>
          <SyncCredentialBar credential={credential} onChange={() => setCredentialsValid(false)} />

          <SyncSourceFields appId={appId} source={source} />

          <SyncFlowDivider />

          <SyncFormSection title="Destination">
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField label="KV secret engine" value={engine} setValue={setEngine} required />
              <TextField
                label="Secret path"
                value={vaultPath}
                setValue={handleUpdatePath}
                required
              />
            </div>
            <p className="text-xs text-neutral-500">
              Secrets will be synced to{' '}
              <span className="break-all font-mono text-zinc-900 dark:text-zinc-100">
                {engine}data/{vaultPath}
              </span>
            </p>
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
