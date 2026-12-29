import GetGithubRepos from '@/graphql/queries/syncing/github/getRepos.gql'
import GetGithubOrgs from '@/graphql/queries/syncing/github/getOrgs.gql'
import CreateNewGhDependabotSync from '@/graphql/mutations/syncing/github/CreateGhDependabotSync.gql'
import { useLazyQuery } from '@apollo/client'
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
    description: 'Make this secret available to any repository in the organization.',
  },
  {
    value: 'private',
    label: 'Private repositories',
    description: 'Make this secret available only to private repositories in the organization.',
  },
]

export const CreateGhDependabotSync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewGhDependabotSync,
    closeModal,
  })

  const [getGhRepos, { loading: loadingRepos }] = useLazyQuery(GetGithubRepos, FRESH_LOOKUP)
  const [getGhOrgs, { loading: loadingOrgs }] = useLazyQuery(GetGithubOrgs, FRESH_LOOKUP)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [repos, setRepos] = useState<GitHubRepoType[]>([])
  const [orgs, setOrgs] = useState<GitHubOrgType[]>([])
  const [isOrgSync, setIsOrgSync] = useState<boolean>(Boolean(stored.org_sync))
  const [selectedRepo, setSelectedRepo] = useState<GitHubRepoType | null>(null)
  const [selectedOrg, setSelectedOrg] = useState<GitHubOrgType | null>(null)
  const [orgVisibility, setOrgVisibility] = useState<string>(stored.visibility ?? 'all')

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
    const orgName = selectedOrg ? selectedOrg.name : stored.org

    setRepos(fetchedRepos)
    setOrgs(fetchedOrgs)
    setSelectedRepo(fetchedRepos.find((repo) => repoFullName(repo) === repoName) ?? null)
    setSelectedOrg(fetchedOrgs.find((org) => org.name === orgName) ?? null)
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const orgSettings: SyncSettings = [
    [selectedOrg?.name, stored.org],
    [orgVisibility, stored.visibility ?? 'all'],
  ]
  const repoSettings: SyncSettings = [
    [selectedRepo && repoFullName(selectedRepo), storedRepoFullName(stored)],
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
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          ...(isOrgSync
            ? { owner: selectedOrg!.name, orgSync: true, repoVisibility: orgVisibility }
            : { repoName: selectedRepo!.name, owner: selectedRepo!.owner, orgSync: false }),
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
                <SyncCombobox
                  label="Repository"
                  items={repos}
                  value={selectedRepo}
                  onChange={setSelectedRepo}
                  itemKey={repoFullName}
                  itemLabel={repoFullName}
                  itemBadge={(repo) => <RepoTypeBadge repo={repo} />}
                />
              )}
            </div>
          </SyncFormSection>
        </>
      )}

      <SyncFormFooter
        onSettings={credentialsValid}
        editing={Boolean(sync)}
        unchanged={unchanged}
        loading={loadingRepos || loadingOrgs || saving}
      />
    </form>
  )
}
