import GetRailwayProjects from '@/graphql/queries/syncing/railway/getProjects.gql'
import CreateNewRailwaySync from '@/graphql/mutations/syncing/railway/createRailwayEnvironmentSync.gql'
import { useLazyQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import {
  ProviderCredentialsType,
  RailwayEnvironmentType,
  RailwayProjectType,
  RailwayServiceType,
} from '@/apollo/graphql'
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

export const CreateRailwaySync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewRailwaySync,
    closeModal,
  })

  const [getRailwayProjects, { loading }] = useLazyQuery(GetRailwayProjects, FRESH_LOOKUP)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [railwayProjects, setRailwayProjects] = useState<RailwayProjectType[]>([])
  const [railwayProject, setRailwayProject] = useState<RailwayProjectType | null>(null)
  const [railwayEnvironment, setRailwayEnvironment] = useState<RailwayEnvironmentType | null>(null)
  const [railwayService, setRailwayService] = useState<RailwayServiceType | null>(null)
  // The sync's service while its project doesn't list it, until another choice is made
  const [missingService, setMissingService] = useState<{ id: string; name: string } | null>(null)

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select a credential to use for this sync')
      return
    }
    const { data } = await getRailwayProjects({ variables: { credentialId: credential.id } })
    const projects: RailwayProjectType[] | undefined = data?.railwayProjects
    if (!projects) return

    // Keep what's chosen, even no service, else what the sync uses
    const chosen = railwayProject
      ? {
          project: railwayProject,
          environment: railwayEnvironment,
          service: railwayService ?? missingService,
        }
      : stored
    const project = projects.find((p) => p.id === chosen.project?.id) ?? null
    const environment =
      project?.environments.find((env) => env.id === chosen.environment?.id) ?? null
    const service = project?.services.find((s) => s.id === chosen.service?.id) ?? null

    setRailwayProjects(projects)
    setRailwayProject(project)
    setRailwayEnvironment(environment)
    setRailwayService(service)
    // Without it the sync would send to the environment's shared variables instead
    setMissingService(project && chosen.service && !service ? chosen.service : null)
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  // Environment and service options belong to the selected project, so clear them on change
  const handleProjectChange = (project: RailwayProjectType | null) => {
    if (project?.id === railwayProject?.id) return
    setRailwayProject(project)
    setRailwayEnvironment(null)
    setRailwayService(null)
    setMissingService(null)
  }

  const handleServiceChange = (service: RailwayServiceType | null) => {
    setRailwayService(service)
    setMissingService(null)
  }

  const settings: SyncSettings = [
    [railwayProject?.id, stored.project?.id],
    [railwayEnvironment?.id, stored.environment?.id],
    [railwayService?.id, stored.service?.id],
  ]

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (!railwayProject || !railwayEnvironment) {
      toast.error('Please select a Railway Project and Environment!')
    } else if (missingService) {
      toast.error('Please select a Railway service, or none')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          railwayProject: { id: railwayProject.id, name: railwayProject.name },
          railwayEnvironment: { id: railwayEnvironment.id, name: railwayEnvironment.name },
          railwayService: railwayService
            ? { id: railwayService.id, name: railwayService.name }
            : null,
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
          providerFilter="railway"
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
                items={railwayProjects}
                value={railwayProject}
                onChange={handleProjectChange}
                itemKey={(project) => project.id}
                itemLabel={(project) => project.name}
                itemDetail={(project) => project.id}
              />
              <SyncCombobox
                label="Project environment"
                items={railwayProject?.environments ?? []}
                value={railwayEnvironment}
                onChange={setRailwayEnvironment}
                itemKey={(env) => env.id}
                itemLabel={(env) => env.name}
                itemDetail={(env) => env.id}
                disabled={!railwayProject}
              />
              <div className="min-w-0 space-y-1.5">
                <SyncCombobox
                  label="Service"
                  items={railwayProject?.services ?? []}
                  value={railwayService}
                  onChange={handleServiceChange}
                  itemKey={(service) => service.id}
                  itemLabel={(service) => service.name}
                  itemDetail={(service) => service.id}
                  noneLabel="None (shared variables)"
                  required={false}
                  disabled={!railwayProject}
                />
                {missingService && (
                  <p className="text-2xs text-amber-700 dark:text-amber-400">
                    This project has no service named{' '}
                    <span className="font-medium">{missingService.name}</span> now. Choose another,
                    or none.
                  </p>
                )}
              </div>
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
