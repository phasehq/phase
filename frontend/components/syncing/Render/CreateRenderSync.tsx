import GetRenderResources from '@/graphql/queries/syncing/render/getResources.gql'
import CreateNewRenderServiceSync from '@/graphql/mutations/syncing/render/createRenderServiceSync.gql'
import { organisationContext } from '@/contexts/organisationContext'
import { useLazyQuery } from '@apollo/client'
import { FormEvent, useContext, useEffect, useState } from 'react'
import {
  ProviderCredentialsType,
  RenderEnvGroupType,
  RenderResourceType,
  RenderServiceType,
} from '@/apollo/graphql'
import { toast } from 'react-toastify'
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
  isUnchanged,
  storedOptions,
  SyncSettings,
  useOpenOnSettings,
  useSaveSync,
  useSyncSource,
} from '../useSyncForm'

const RESOURCE_TYPES = [
  { value: RenderResourceType.Service, label: 'Service' },
  { value: RenderResourceType.EnvironmentGroup, label: 'Environment group' },
]

// Syncs store the enum's values, while the mutation takes its names
const STORED_RESOURCE_TYPES: Record<string, RenderResourceType> = {
  service: RenderResourceType.Service,
  envgroup: RenderResourceType.EnvironmentGroup,
}

export const CreateRenderSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)
  const storedType: RenderResourceType | undefined = STORED_RESOURCE_TYPES[stored.resource_type]

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewRenderServiceSync,
    closeModal,
  })

  const [getRenderResources, { loading }] = useLazyQuery(GetRenderResources)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [resourceType, setResourceType] = useState<RenderResourceType>(
    storedType ?? RenderResourceType.Service
  )
  const [renderServices, setRenderServices] = useState<RenderServiceType[]>([])
  const [renderService, setRenderService] = useState<RenderServiceType | null>(null)
  const [renderEnvgroups, setRenderEnvgroups] = useState<RenderEnvGroupType[]>([])
  const [renderEnvgroup, setRenderEnvgroup] = useState<RenderEnvGroupType | null>(null)
  const [secretFileName, setSecretFileName] = useState<string>(stored.secret_file_name ?? '')

  const envFileName = source.env
    ? `${source.env.app.name.replace(/ /g, '-')}.${source.env.name}`.toLowerCase()
    : null

  // A default for new syncs only: an existing sync keeps its file name
  useEffect(() => {
    if (!sync && envFileName) setSecretFileName(envFileName)
  }, [sync, envFileName])

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select a credential to use for this sync')
      return
    }
    const { data } = await getRenderResources({
      variables: { credentialId: credential.id },
      fetchPolicy: 'network-only',
    })
    if (!data?.renderServices) return
    const services: RenderServiceType[] = data.renderServices
    const envgroups: RenderEnvGroupType[] = data.renderEnvgroups ?? []

    // Keep what's chosen, or what the sync uses, wherever these credentials can still see it
    const storedId = (type: RenderResourceType) =>
      storedType === type ? stored.resource_id : undefined
    const serviceId = renderService ? renderService.id : storedId(RenderResourceType.Service)
    const envgroupId = renderEnvgroup
      ? renderEnvgroup.id
      : storedId(RenderResourceType.EnvironmentGroup)

    setRenderServices(services)
    setRenderEnvgroups(envgroups)
    setRenderService(services.find((service) => service.id === serviceId) ?? null)
    setRenderEnvgroup(envgroups.find((envgroup) => envgroup.id === envgroupId) ?? null)
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const resource = resourceType === RenderResourceType.Service ? renderService : renderEnvgroup

  const settings: SyncSettings = [
    [resourceType, storedType],
    [resource?.id, stored.resource_id],
    [secretFileName, stored.secret_file_name ?? ''],
  ]

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (!resource) {
      toast.error('Please select a Render Service or Environment Group')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          resourceId: resource.id,
          resourceName: resource.name,
          resourceType,
          secretFileName: secretFileName || null,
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
          providerFilter="render"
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
              label="Resource type"
              value={resourceType}
              onChange={setResourceType}
              options={RESOURCE_TYPES}
              required
            />
            <div className="grid gap-4 sm:grid-cols-2">
              {resourceType === RenderResourceType.Service ? (
                <SyncCombobox
                  key="service"
                  label="Service"
                  items={renderServices}
                  value={renderService}
                  onChange={setRenderService}
                  itemKey={(service) => service.id}
                  itemLabel={(service) => service.name}
                  itemDetail={(service) => service.id}
                />
              ) : (
                <>
                  <SyncCombobox
                    key="envgroup"
                    label="Environment group"
                    items={renderEnvgroups}
                    value={renderEnvgroup}
                    onChange={setRenderEnvgroup}
                    itemKey={(envgroup) => envgroup.id}
                    itemLabel={(envgroup) => envgroup.name}
                    itemDetail={(envgroup) => envgroup.id}
                  />
                  <SyncTextField
                    label="Secret file name"
                    value={secretFileName}
                    onChange={setSecretFileName}
                    required
                    hint="Secrets synced to Environment Groups on Render are added as Secret Files."
                  />
                </>
              )}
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
