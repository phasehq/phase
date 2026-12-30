import GetGithubRepos from '@/graphql/queries/syncing/github/getRepos.gql'
import GetGithubOrgs from '@/graphql/queries/syncing/github/getOrgs.gql'
import GetGithubEnvironments from '@/graphql/queries/syncing/github/getEnvironments.gql'
import CreateNewGhActionsSync from '@/graphql/mutations/syncing/github/CreateGhActionsSync.gql'
import { useLazyQuery, useQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import { GitHubOrgType, GitHubRepoType, ProviderCredentialsType } from '@/apollo/graphql'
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
import { RepoTypeBadge, repoFullName, storedRepoFullName, SYNC_TO } from './GhSyncParts'

const VISIBILITY_OPTIONS = [
  {
    value: 'all',
    label: 'All repositories',
    description: 'Make this secret available to all repositories in the organization.',
  },
  {
    value: 'private',
    label: 'Private repositories',
    description: 'Make this secret available only to private repositories in the organization.',
  },
]

export const CreateGhActionsSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewGhActionsSync,
    closeModal,
  })

  const [getGhRepos, { loading: loadingRepos }] = useLazyQuery(GetGithubRepos, FRESH_LOOKUP)
  const [getGhOrgs, { loading: loadingOrgs }] = useLazyQuery(GetGithubOrgs, FRESH_LOOKUP)
  const [getGhEnvironments, { loading: loadingEnvironments }] = useLazyQuery(
    GetGithubEnvironments,
    FRESH_LOOKUP
  )

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [repos, setRepos] = useState<GitHubRepoType[]>([])
  const [orgs, setOrgs] = useState<GitHubOrgType[]>([])
  const [isOrgSync, setIsOrgSync] = useState<boolean>(Boolean(stored.org_sync))
  const [selectedRepo, setSelectedRepo] = useState<GitHubRepoType | null>(null)
  const [selectedEnvironment, setSelectedEnvironment] = useState<string | null>(null)
  // The sync's environment while its repo doesn't list it, until another choice is made
  const [missingEnvironment, setMissingEnvironment] = useState<string | null>(null)
  const [selectedOrg, setSelectedOrg] = useState<GitHubOrgType | null>(null)
  const [orgVisibility, setOrgVisibility] = useState<string>(stored.visibility ?? 'all')

  const { data: environmentsData } = useQuery(GetGithubEnvironments, {
    variables: {
      credentialId: credential?.id,
      owner: selectedRepo?.owner,
      repoName: selectedRepo?.name,
    },
    skip: !credentialsValid || !credential || !selectedRepo,
  })
  const environments: string[] = (environmentsData?.githubEnvironments ?? []).filter(Boolean)

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select a credential to use for this sync')
      return
    }
    const [reposResult, orgsResult] = await Promise.all([
      getGhRepos({ variables: { credentialId: credential.id } }),
      getGhOrgs({ variables: { credentialId: credential.id } }),
    ])
    const fetchedRepos: GitHubRepoType[] | undefined = reposResult.data?.githubRepos
    if (!fetchedRepos) return
    const fetchedOrgs: GitHubOrgType[] = orgsResult.data?.githubOrgs ?? []

    // Keep what's chosen, or what the sync uses, wherever these credentials can still see it
    const repoName = selectedRepo ? repoFullName(selectedRepo) : storedRepoFullName(stored)
    const repo = fetchedRepos.find((r) => repoFullName(r) === repoName) ?? null
    const orgName = selectedOrg ? selectedOrg.name : stored.org
    const org = fetchedOrgs.find((o) => o.name === orgName) ?? null

    const environmentName: string | null | undefined = selectedRepo
      ? selectedEnvironment ?? missingEnvironment
      : stored.environment_name
    let environment: string | null = null
    let missing = false
    if (repo && environmentName) {
      const { data } = await getGhEnvironments({
        variables: { credentialId: credential.id, owner: repo.owner, repoName: repo.name },
      })
      const listed: (string | null)[] | undefined = data?.githubEnvironments
      // Kept when the list couldn't be read, which doesn't show that it's gone
      environment = listed ? listed.find((env) => env === environmentName) ?? null : environmentName
      missing = !environment
    }

    setRepos(fetchedRepos)
    setOrgs(fetchedOrgs)
    setSelectedRepo(repo)
    setSelectedEnvironment(environment)
    setMissingEnvironment(missing && environmentName ? environmentName : null)
    setSelectedOrg(org)
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const handleRepoChange = (repo: GitHubRepoType | null) => {
    setSelectedRepo(repo)
    // Environments belong to a repo
    setSelectedEnvironment(null)
    setMissingEnvironment(null)
  }

  const handleEnvironmentChange = (environment: string | null) => {
    setSelectedEnvironment(environment)
    setMissingEnvironment(null)
  }

  const orgSettings: SyncSettings = [
    [selectedOrg?.name, stored.org],
    [orgVisibility, stored.visibility ?? 'all'],
  ]
  const repoSettings: SyncSettings = [
    [selectedRepo && repoFullName(selectedRepo), storedRepoFullName(stored)],
    [selectedEnvironment, stored.environment_name],
  ]
  const settings: SyncSettings = [
    [isOrgSync, Boolean(stored.org_sync)],
    ...(isOrgSync ? orgSettings : repoSettings),
  ]

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (isOrgSync && !selectedOrg) {
      toast.error('Please select an organization to sync with!')
    } else if (!isOrgSync && !selectedRepo) {
      toast.error('Please select a repo to sync with!')
    } else if (!isOrgSync && missingEnvironment) {
      toast.error('Please select a GitHub environment, or none')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          ...(isOrgSync
            ? { owner: selectedOrg!.name, orgSync: true, repoVisibility: orgVisibility }
            : {
                repoName: selectedRepo!.name,
                owner: selectedRepo!.owner,
                environmentName: selectedEnvironment,
                orgSync: false,
              }),
        },
        settings
      )
    }
  }

  if (opening) return <SyncFormLoading />

  const unchanged = isUnchanged(sync, source, credential, settings)

  const visibility = VISIBILITY_OPTIONS.find((option) => option.value === orgVisibility)

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {!credentialsValid ? (
        <ProviderCredentialPicker
          credential={credential}
          setCredential={setCredential}
          orgId={organisation!.id}
          providerFilter="github"
          setDefault={!sync}
          disabled={loadingRepos || loadingOrgs}
        />
      ) : (
        <>
          <SyncCredentialBar credential={credential} onChange={() => setCredentialsValid(false)} />

          <SyncSourceFields appId={appId} source={source} />

          <SyncFlowDivider />

          <SyncFormSection title="Destination">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <SyncPills
                  label="Sync to"
                  value={isOrgSync}
                  onChange={setIsOrgSync}
                  options={SYNC_TO}
                  required
                />
              </div>
              {isOrgSync ? (
                <>
                  <SyncCombobox
                    label="Organization"
                    items={orgs}
                    value={selectedOrg}
                    onChange={setSelectedOrg}
                    itemKey={(org) => org.name ?? ''}
                    itemLabel={(org) => org.name ?? ''}
                    itemDetail={(org) => org.role}
                  />
                  <div className="space-y-1.5">
                    <SyncPills
                      label="Repository access"
                      value={orgVisibility}
                      onChange={setOrgVisibility}
                      options={VISIBILITY_OPTIONS}
                      required
                    />
                    <p className="text-2xs text-neutral-500">{visibility?.description}</p>
                  </div>
                </>
              ) : (
                <>
                  <SyncCombobox
                    label="Repository"
                    items={repos}
                    value={selectedRepo}
                    onChange={handleRepoChange}
                    itemKey={repoFullName}
                    itemLabel={repoFullName}
                    itemBadge={(repo) => <RepoTypeBadge repo={repo} />}
                  />
                  <div className="space-y-1.5">
                    <SyncCombobox
                      label="GitHub environment"
                      items={environments}
                      value={selectedEnvironment}
                      onChange={handleEnvironmentChange}
                      itemKey={(env) => env}
                      itemLabel={(env) => env}
                      noneLabel="No environment (repo-level)"
                      required={false}
                      disabled={!selectedRepo}
                    />
                    {missingEnvironment && (
                      <p className="text-2xs text-amber-700 dark:text-amber-400">
                        This repo has no environment named{' '}
                        <span className="font-medium">{missingEnvironment}</span> now. Choose
                        another, or none.
                      </p>
                    )}
                  </div>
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
        loading={loadingRepos || loadingOrgs || loadingEnvironments || saving}
      />
    </form>
  )
}
