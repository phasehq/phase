import GetGitLabResources from '@/graphql/queries/syncing/gitlab/getResources.gql'
import GetGitLabEnvironments from '@/graphql/queries/syncing/gitlab/getEnvironments.gql'
import GetGitLabGroupEnvironmentScopes from '@/graphql/queries/syncing/gitlab/getGroupEnvironmentScopes.gql'
import CreateNewGitlabCiSync from '@/graphql/mutations/syncing/gitlab/createGitlabCISync.gql'
import { useLazyQuery, useQuery } from '@apollo/client'
import { FormEvent, ReactNode, useContext, useState } from 'react'
import { GitLabGroupType, GitLabProjectType, ProviderCredentialsType } from '@/apollo/graphql'
import { Description, Field, Label } from '@headlessui/react'
import { FaExternalLinkAlt } from 'react-icons/fa'
import { toast } from 'react-toastify'
import { organisationContext } from '@/contexts/organisationContext'
import { ToggleSwitch } from '@/components/common/ToggleSwitch'
import {
  findStoredGitLabResource,
  GITLAB_ALL_ENVIRONMENTS_SCOPE,
  isValidGitLabEnvironmentScope,
} from '@/utils/syncing/gitlab'
import { ProviderCredentialPicker } from '../ProviderCredentialPicker'
import type { SyncFormProps } from '../SyncForm'
import {
  SYNC_LABEL,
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
  isUnchanged,
  storedOptions,
  SyncSettings,
  useOpenOnSettings,
  useSaveSync,
  useSyncSource,
} from '../useSyncForm'
import { GitLabEnvironmentScopePicker } from './GitLabEnvironmentScopePicker'

const RESOURCE_TYPES = [
  { value: false, label: 'Project' },
  { value: true, label: 'Group' },
]

type GitLabResource = { id?: string | null }

const projectLabel = (project: GitLabProjectType) =>
  project.namespace?.name ? `${project.namespace.name}/${project.name}` : project.name ?? ''

/** A toggle for how GitLab treats the synced variables */
const VariableToggle = (props: {
  label: string
  value: boolean
  onChange: (value: boolean) => void
  docsUrl: string
  children: ReactNode
}) => {
  const { label, value, onChange, docsUrl, children } = props

  return (
    <Field className="flex items-start justify-between gap-4">
      <div className="min-w-0 flex-1 space-y-1">
        <Label className={SYNC_LABEL}>{label}</Label>
        <Description className="text-2xs text-neutral-500">
          {children}{' '}
          <a
            href={docsUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-emerald-600 hover:underline dark:text-emerald-500"
          >
            GitLab docs
            <FaExternalLinkAlt className="text-[9px]" />
          </a>
        </Description>
      </div>
      <ToggleSwitch value={value} onToggle={() => onChange(!value)} />
    </Field>
  )
}

export const CreateGitLabCISync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)
  const storedIsGroup = Boolean(stored.is_group)
  // Older syncs have no scope: saving them stores all environments
  const storedScope: string = stored.environment_scope || GITLAB_ALL_ENVIRONMENTS_SCOPE

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewGitlabCiSync,
    closeModal,
  })

  const [getGitLabResources, { loading }] = useLazyQuery(GetGitLabResources)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [projects, setProjects] = useState<GitLabProjectType[]>([])
  const [groups, setGroups] = useState<GitLabGroupType[]>([])
  const [isGroup, setIsGroup] = useState(storedIsGroup)
  const [selectedProject, setSelectedProject] = useState<GitLabProjectType | null>(null)
  const [selectedGroup, setSelectedGroup] = useState<GitLabGroupType | null>(null)
  const [environmentScope, setEnvironmentScope] = useState(storedScope)
  const [isMasked, setMasked] = useState<boolean>(Boolean(stored.masked))
  const [isProtected, setProtected] = useState<boolean>(Boolean(stored.protected))

  // Environments only exist on projects. For groups, suggest the scopes already used
  // by the group's variables, like GitLab does.
  const { data: environmentsData, loading: loadingEnvironments } = useQuery(GetGitLabEnvironments, {
    variables: {
      credentialId: credential?.id,
      projectId: selectedProject?.id,
    },
    skip: !credentialsValid || !credential || !selectedProject || isGroup,
  })

  const { data: groupScopesData, loading: loadingGroupScopes } = useQuery(
    GetGitLabGroupEnvironmentScopes,
    {
      variables: {
        credentialId: credential?.id,
        groupPath: selectedGroup?.fullPath,
      },
      skip: !credentialsValid || !credential || !selectedGroup || !isGroup,
    }
  )

  const environments: string[] = isGroup
    ? groupScopesData?.gitlabGroupEnvironmentScopes || []
    : environmentsData?.gitlabEnvironments || []

  const findStored = <T extends GitLabResource>(
    items: T[],
    pathOf: (item: T) => string | null | undefined
  ) =>
    findStoredGitLabResource(
      items,
      stored,
      pathOf,
      Boolean(sync) && credential?.id === sync?.authentication?.id
    )

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select a credential to use for this sync')
      return
    }
    const { data } = await getGitLabResources({
      variables: { credentialId: credential.id },
      fetchPolicy: 'network-only',
    })
    if (!data) return
    const fetchedProjects: GitLabProjectType[] = data.gitlabProjects ?? []
    const fetchedGroups: GitLabGroupType[] = data.gitlabGroups ?? []

    // Keep what's chosen, or what the sync uses, wherever these credentials can still see it
    const project = selectedProject
      ? fetchedProjects.find((p) => p.id === selectedProject.id)
      : !storedIsGroup && findStored(fetchedProjects, (p) => p.pathWithNamespace)
    const group = selectedGroup
      ? fetchedGroups.find((g) => g.id === selectedGroup.id)
      : storedIsGroup && findStored(fetchedGroups, (g) => g.fullPath)

    setProjects(fetchedProjects)
    setGroups(fetchedGroups)
    setSelectedProject(project || null)
    setSelectedGroup(group || null)
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const handleCredentialChange = (cred: ProviderCredentialsType) => {
    // Projects and groups belong to the GitLab instance of the credential
    if (cred.id !== credential?.id) {
      setSelectedProject(null)
      setSelectedGroup(null)
      setEnvironmentScope(storedScope)
    }
    setCredential(cred)
  }

  const handleResourceTypeChange = (group: boolean) => {
    setIsGroup(group)
    setEnvironmentScope(GITLAB_ALL_ENVIRONMENTS_SCOPE)
  }

  const handleProjectChange = (project: GitLabProjectType | null) => {
    // A scope chosen for another project may not apply to this one
    if (selectedProject && project && project.id !== selectedProject.id)
      setEnvironmentScope(GITLAB_ALL_ENVIRONMENTS_SCOPE)
    setSelectedProject(project)
  }

  const handleGroupChange = (group: GitLabGroupType | null) => {
    // A scope chosen for another group may not apply to this one
    if (selectedGroup && group && group.id !== selectedGroup.id)
      setEnvironmentScope(GITLAB_ALL_ENVIRONMENTS_SCOPE)
    setSelectedGroup(group)
  }

  const resource = isGroup
    ? selectedGroup && { id: selectedGroup.id, path: selectedGroup.fullPath }
    : selectedProject && { id: selectedProject.id, path: selectedProject.pathWithNamespace }

  const settings: SyncSettings = [
    [isGroup, storedIsGroup],
    // Older syncs only stored the path
    stored.resource_id
      ? [resource?.id, stored.resource_id]
      : [resource?.path, stored.resource_path],
    [isMasked, Boolean(stored.masked)],
    [isProtected, Boolean(stored.protected)],
    [environmentScope.trim(), storedScope],
  ]

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (!resource) {
      toast.error(`Please select a ${isGroup ? 'group' : 'project'} to sync with!`)
    } else if (!isValidGitLabEnvironmentScope(environmentScope)) {
      toast.error('Please enter a valid GitLab environment scope!')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          resourcePath: resource.path,
          resourceId: resource.id,
          isGroup,
          masked: isMasked,
          protected: isProtected,
          environmentScope,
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
          setCredential={handleCredentialChange}
          orgId={organisation!.id}
          providerFilter="gitlab"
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
              value={isGroup}
              onChange={handleResourceTypeChange}
              options={RESOURCE_TYPES}
              required
            />
            <div className="grid gap-4 sm:grid-cols-2">
              {isGroup ? (
                <SyncCombobox
                  key="group"
                  label="Group"
                  items={groups}
                  value={selectedGroup}
                  onChange={handleGroupChange}
                  itemKey={(group) => group.id ?? ''}
                  itemLabel={(group) => group.fullName ?? ''}
                  itemDetail={(group) => group.fullPath}
                />
              ) : (
                <SyncCombobox
                  key="project"
                  label="Project"
                  items={projects}
                  value={selectedProject}
                  onChange={handleProjectChange}
                  itemKey={(project) => project.id ?? ''}
                  itemLabel={projectLabel}
                  itemDetail={(project) => project.pathWithNamespace}
                />
              )}
              <GitLabEnvironmentScopePicker
                value={environmentScope}
                onChange={setEnvironmentScope}
                environments={environments}
                loading={isGroup ? loadingGroupScopes : loadingEnvironments}
                isGroup={isGroup}
              />
              <VariableToggle
                label="Protect variables"
                value={isProtected}
                onChange={setProtected}
                docsUrl="https://docs.gitlab.com/ee/ci/variables/"
              >
                Only available in pipelines that run on protected branches or protected tags.
              </VariableToggle>
              <VariableToggle
                label="Mask variables"
                value={isMasked}
                onChange={setMasked}
                docsUrl="https://docs.gitlab.com/ee/ci/variables/#mask-a-cicd-variable"
              >
                Values are masked in job logs. A variable fails to sync if its value doesn&apos;t
                meet GitLab&apos;s masking requirements.
              </VariableToggle>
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
