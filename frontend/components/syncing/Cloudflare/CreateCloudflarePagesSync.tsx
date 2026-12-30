import GetCfPages from '@/graphql/queries/syncing/cloudflare/getPages.gql'
import CreateNewCfPagesSync from '@/graphql/mutations/syncing/cloudflare/CreateCfPagesSync.gql'
import { useLazyQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import { CloudFlarePagesType, ProviderCredentialsType } from '@/apollo/graphql'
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

const PROJECT_ENVS = [
  { value: 'preview', label: 'Preview' },
  { value: 'production', label: 'Production' },
]

export const CreateCloudflarePagesSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewCfPagesSync,
    closeModal,
  })

  const [getCloudflarePages, { loading }] = useLazyQuery(GetCfPages, FRESH_LOOKUP)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [cfProjects, setCfProjects] = useState<CloudFlarePagesType[]>([])
  const [cfProject, setCfProject] = useState<CloudFlarePagesType | null>(null)
  const [cfEnv, setCfEnv] = useState<string>(stored.environment ?? 'preview')

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select a credential to use for this sync')
      return
    }
    const { data } = await getCloudflarePages({ variables: { credentialId: credential.id } })
    const projects: CloudFlarePagesType[] | undefined = data?.cloudflarePagesProjects
    if (!projects) return

    // By name, which the sync sends to: some stored syncs lack the project's id
    const projectName = cfProject ? cfProject.name : stored.project_name
    setCfProjects(projects)
    setCfProject(projects.find((project) => project.name === projectName) ?? null)
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const settings: SyncSettings = [
    [cfProject?.name, stored.project_name],
    [cfEnv, stored.environment],
  ]

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (!cfProject) {
      toast.error('Please select a Cloudflare Pages project')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          projectName: cfProject.name,
          deploymentId: cfProject.deploymentId,
          projectEnv: cfEnv,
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
                label="Project"
                items={cfProjects}
                value={cfProject}
                onChange={setCfProject}
                itemKey={(project) => project.name ?? ''}
                itemLabel={(project) => project.name ?? ''}
                itemDetail={(project) => project.deploymentId}
              />
              <SyncPills
                label="Project environment"
                value={cfEnv}
                onChange={setCfEnv}
                options={PROJECT_ENVS}
                required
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
