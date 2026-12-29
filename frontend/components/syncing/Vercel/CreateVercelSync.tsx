import GetVercelProjects from '@/graphql/queries/syncing/vercel/getProject.gql'
import CreateNewVercelSync from '@/graphql/mutations/syncing/vercel/createVercelSync.gql'
import { useLazyQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import {
  ProviderCredentialsType,
  VercelEnvironmentType,
  VercelProjectType,
  VercelTeamProjectsType,
} from '@/apollo/graphql'
import clsx from 'clsx'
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

const SECRET_TYPES = [
  { value: 'plain', label: 'Plain text' },
  { value: 'encrypted', label: 'Encrypted' },
  { value: 'sensitive', label: 'Sensitive' },
]

const ENV_TYPE_BADGE: Record<string, string> = {
  all: 'bg-zinc-500/15 text-zinc-700 dark:text-zinc-300',
  standard: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  custom: 'bg-purple-500/15 text-purple-700 dark:text-purple-300',
}

const productionOf = (project: VercelProjectType | null) =>
  project?.environments?.find((env) => env?.slug === 'production') ?? null

export const CreateVercelSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewVercelSync,
    closeModal,
  })

  const [getVercelProjects, { loading }] = useLazyQuery(GetVercelProjects, FRESH_LOOKUP)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [vercelTeams, setVercelTeams] = useState<VercelTeamProjectsType[]>([])
  const [vercelTeam, setVercelTeam] = useState<VercelTeamProjectsType | null>(null)
  const [vercelProject, setVercelProject] = useState<VercelProjectType | null>(null)
  const [vercelEnvironment, setVercelEnvironment] = useState<VercelEnvironmentType | null>(null)
  // The environment an existing sync sends to, when the project no longer lists it
  const [missingEnvironment, setMissingEnvironment] = useState<string | null>(null)
  const [secretType, setSecretType] = useState<string>(stored.secret_type ?? 'encrypted')

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select credentials to use for this sync')
      return
    }
    const { data } = await getVercelProjects({ variables: { credentialId: credential.id } })
    const teams: VercelTeamProjectsType[] | undefined = data?.vercelProjects
    if (!teams) return

    // Keep what's chosen, or what the sync uses, wherever these credentials can still see it
    const teamId = vercelTeam ? vercelTeam.id : stored.team?.id
    const projectId = vercelProject ? vercelProject.id : stored.project?.id
    const team =
      teams.find((t) => t.id === teamId) ??
      // Older syncs didn't store their team
      teams.find((t) => t.projects?.some((p) => p?.id === projectId)) ??
      teams[0] ??
      null
    const project = team?.projects?.find((p) => p?.id === projectId) ?? null
    const envSlug = vercelEnvironment ? vercelEnvironment.slug : stored.environment
    // Production only when none was chosen: an environment that's gone isn't swapped for it
    const environment = envSlug
      ? project?.environments?.find((env) => env?.slug === envSlug) ?? null
      : productionOf(project)

    setVercelTeams(teams)
    setVercelTeam(team)
    setVercelProject(project)
    setVercelEnvironment(environment)
    setMissingEnvironment(project && envSlug && !environment ? envSlug : null)
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const handleTeamChange = (team: VercelTeamProjectsType | null) => {
    setVercelTeam(team)
    setVercelProject(null)
    setVercelEnvironment(null)
    setMissingEnvironment(null)
  }

  const handleProjectChange = (project: VercelProjectType | null) => {
    setVercelProject(project)
    // Production, as the sync mutation defaults to
    setVercelEnvironment(productionOf(project))
    setMissingEnvironment(null)
  }

  const handleEnvironmentChange = (environment: VercelEnvironmentType | null) => {
    setVercelEnvironment(environment)
    setMissingEnvironment(null)
  }

  const settings: SyncSettings = [
    [vercelProject?.id, stored.project?.id],
    // Older syncs stored none, and send to production
    [vercelEnvironment?.slug, stored.environment ?? 'production'],
    [secretType, stored.secret_type ?? 'encrypted'],
  ]

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (!vercelTeam) {
      toast.error('Please select a Vercel team!')
    } else if (!vercelProject) {
      toast.error('Please select a Vercel project!')
    } else if (!vercelEnvironment) {
      toast.error('Please select a Vercel environment!')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          projectId: vercelProject.id,
          projectName: vercelProject.name,
          teamId: vercelTeam.id,
          teamName: vercelTeam.teamName,
          environment: vercelEnvironment.slug,
          secretType,
        },
        settings
      )
    }
  }

  if (opening) return <SyncFormLoading />

  const unchanged = isUnchanged(sync, source, credential, settings)

  const projects = (vercelTeam?.projects ?? []).filter(
    (project): project is VercelProjectType => project !== null
  )
  const environments = (vercelProject?.environments ?? []).filter(
    (env): env is VercelEnvironmentType => env !== null
  )

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {!credentialsValid ? (
        <ProviderCredentialPicker
          credential={credential}
          setCredential={setCredential}
          orgId={organisation!.id}
          providerFilter="vercel"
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
                label="Team"
                items={vercelTeams}
                value={vercelTeam}
                onChange={handleTeamChange}
                itemKey={(team) => team.id}
                itemLabel={(team) => team.teamName}
                itemDetail={(team) => team.id}
              />
              <SyncCombobox
                label="Project"
                items={projects}
                value={vercelProject}
                onChange={handleProjectChange}
                itemKey={(project) => project.id}
                itemLabel={(project) => project.name}
                itemDetail={(project) => project.id}
                disabled={!vercelTeam}
              />
              <div className="min-w-0 space-y-1.5">
                <SyncCombobox
                  label="Project environment"
                  items={environments}
                  value={vercelEnvironment}
                  onChange={handleEnvironmentChange}
                  itemKey={(env) => env.id}
                  itemLabel={(env) => env.name}
                  itemDetail={(env) => env.id}
                  itemBadge={(env) =>
                    env.type ? (
                      <span
                        className={clsx(
                          'shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium capitalize',
                          ENV_TYPE_BADGE[env.type]
                        )}
                      >
                        {env.type}
                      </span>
                    ) : null
                  }
                  disabled={!vercelProject}
                />
                {missingEnvironment && (
                  <p className="text-2xs text-amber-700 dark:text-amber-400">
                    This project has no environment named{' '}
                    <span className="font-medium">{missingEnvironment}</span> now. Choose another.
                  </p>
                )}
              </div>
              <SyncPills
                label="Secret type"
                value={secretType}
                onChange={setSecretType}
                options={SECRET_TYPES}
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
