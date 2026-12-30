import GetCfWorkers from '@/graphql/queries/syncing/cloudflare/getWorkers.gql'
import CreateNewCfWorkersSync from '@/graphql/mutations/syncing/cloudflare/CreateCfWorkersSync.gql'
import { useLazyQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import { CloudflareWorkerType, ProviderCredentialsType } from '@/apollo/graphql'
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
  SyncSourceFields,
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

export const CreateCloudflareWorkersSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewCfWorkersSync,
    closeModal,
  })

  const [getCloudflareWorkers, { loading }] = useLazyQuery(GetCfWorkers, FRESH_LOOKUP)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [cfWorkers, setCfWorkers] = useState<CloudflareWorkerType[]>([])
  const [cfWorker, setCfWorker] = useState<CloudflareWorkerType | null>(null)

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select a credential to use for this sync')
      return
    }
    const { data } = await getCloudflareWorkers({ variables: { credentialId: credential.id } })
    const workers: CloudflareWorkerType[] | undefined = data?.cloudflareWorkers
    if (!workers) return

    const workerName = cfWorker ? cfWorker.name : stored.worker_name
    setCfWorkers(workers)
    setCfWorker(workers.find((worker) => worker.name === workerName) ?? null)
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const settings: SyncSettings = [[cfWorker?.name, stored.worker_name]]

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (!cfWorker) {
      toast.error('Please select a Cloudflare Worker')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          workerName: cfWorker.name,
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
          providerFilter="cloudflare"
          setDefault={!sync}
          disabled={loading}
        />
      ) : (
        <>
          <SyncCredentialBar credential={credential} onChange={() => setCredentialsValid(false)} />

          <SyncSourceFields appId={appId} source={source} />

          <SyncFlowDivider />

          <SyncFormSection title="Destination">
            <div className="grid gap-4 sm:grid-cols-2">
              <SyncCombobox
                label="Worker"
                items={cfWorkers}
                value={cfWorker}
                onChange={setCfWorker}
                itemKey={(worker) => worker.name ?? ''}
                itemLabel={(worker) => worker.name ?? ''}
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
