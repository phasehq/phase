import GetNetlifySites from '@/graphql/queries/syncing/netlify/getSites.gql'
import CreateNewNetlifySync from '@/graphql/mutations/syncing/netlify/createNetlifySync.gql'
import { useLazyQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import { Description, Field, Label } from '@headlessui/react'
import { toast } from 'react-toastify'
import { NetlifySiteType, NetlifyTeamType, ProviderCredentialsType } from '@/apollo/graphql'
import { Alert } from '@/components/common/Alert'
import { Checkbox } from '@/components/common/Checkbox'
import { ToggleSwitch } from '@/components/common/ToggleSwitch'
import { organisationContext } from '@/contexts/organisationContext'
import {
  NETLIFY_BRANCH_REGEX,
  NETLIFY_CONTEXTS,
  NetlifyContext,
  netlifyContextPhrase,
  netlifySecretAllowed,
} from '@/utils/syncing/netlify'
import { ProviderCredentialPicker } from '../ProviderCredentialPicker'
import type { SyncFormProps } from '../SyncForm'
import {
  Required,
  SYNC_LABEL,
  SyncCombobox,
  SyncCredentialBar,
  SyncFlowDivider,
  SyncFormFooter,
  SyncFormLoading,
  SyncFormSection,
  SyncSourceFields,
  SyncTextField,
} from '../SyncFormParts'
import {
  consentNeeded,
  isUnchanged,
  storedOptions,
  SyncSettings,
  useOpenOnSettings,
  useSaveSync,
  useSyncSource,
} from '../useSyncForm'

const sitesOf = (team: NetlifyTeamType | null) =>
  (team?.sites ?? []).filter((site): site is NetlifySiteType => site !== null)

export const CreateNetlifySync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewNetlifySync,
    closeModal,
  })

  const [getNetlifySites, { loading }] = useLazyQuery(GetNetlifySites, {
    // Each check reaches Netlify again, and shows its error inline
    fetchPolicy: 'network-only',
    context: { suppressGlobalErrorToast: true },
  })

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [accessError, setAccessError] = useState<string | null>(null)
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [teams, setTeams] = useState<NetlifyTeamType[]>([])
  const [team, setTeam] = useState<NetlifyTeamType | null>(null)
  const [site, setSite] = useState<NetlifySiteType | null>(null)
  const [context, setContext] = useState<string>(stored.context ?? 'production')
  const [branch, setBranch] = useState<string>(stored.branch ?? '')
  const [secret, setSecret] = useState<boolean>(stored.secret ?? false)
  const [consentGiven, setConsentGiven] = useState(false)

  const secretAllowed = netlifySecretAllowed(context)
  const branchError =
    context === 'branch' && !NETLIFY_BRANCH_REGEX.test(branch.trim())
      ? 'Enter the name of the branch, such as staging, or a prefix such as release/*.'
      : null
  const phrase = netlifyContextPhrase(context, branch.trim())

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select credentials to use for this sync')
      return
    }

    setAccessError(null)
    const { data, error } = await getNetlifySites({ variables: { credentialId: credential.id } })
    if (error || !data) {
      setAccessError(error?.message ?? 'Could not reach Netlify.')
      return
    }
    const found = (data.netlifySites ?? []).filter(Boolean) as NetlifyTeamType[]

    // Keep what's chosen, or the sync's site, wherever these credentials can still see it
    const siteId = site ? site.id : stored.site?.id
    const nextTeam =
      (team && found.find((option) => option.id === team.id)) ??
      found.find((option) => sitesOf(option).some((s) => s.id === siteId)) ??
      found.find((option) => sitesOf(option).length) ??
      found[0] ??
      null

    setTeams(found)
    setTeam(nextTeam)
    setSite(sitesOf(nextTeam).find((s) => s.id === siteId) ?? null)
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const changeConnection = () => {
    setCredentialsValid(false)
    setConsentGiven(false)
  }

  const handleTeamChange = (next: NetlifyTeamType | null) => {
    setTeam(next)
    setSite(null)
    setConsentGiven(false)
  }

  const handleSiteChange = (next: NetlifySiteType | null) => {
    setSite(next)
    setConsentGiven(false)
  }

  const handleContextChange = (next: NetlifyContext | null) => {
    if (!next) return
    setContext(next.id)
    if (!netlifySecretAllowed(next.id)) setSecret(false)
    setConsentGiven(false)
  }

  const settings: SyncSettings = [
    [site?.id, stored.site?.id],
    [context, stored.context],
    [context === 'branch' ? branch.trim() : null, stored.branch],
    [secretAllowed && secret, stored.secret ?? false],
  ]
  const asksConsent = consentNeeded(sync, credential, settings)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (!site) {
      toast.error('Choose a Netlify site')
    } else if (branchError) {
      toast.error(branchError)
    } else if (asksConsent && !consentGiven) {
      toast.error('Please confirm that you understand what this sync will change')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          siteId: site.id,
          context,
          branch: context === 'branch' ? branch.trim() : null,
          secret: secretAllowed && secret,
        },
        settings
      )
    }
  }

  if (opening) return <SyncFormLoading />

  const unchanged = isUnchanged(sync, source, credential, settings)

  const sites = sitesOf(team)
  const contextOption = NETLIFY_CONTEXTS.find((option) => option.id === context) ?? null

  const consentPoints = [
    `Phase will overwrite the site's ${phrase} for the keys it syncs`,
    context === 'all'
      ? `Phase will delete the site's ${phrase} for keys that aren't in Phase`
      : `Phase will delete the site's ${phrase} for keys that aren't in Phase; values set for other contexts, or for every context, stay`,
    ...(context === 'all'
      ? ['Keys that already have a value per deploy context in Netlify are left unchanged']
      : []),
    ...(secretAllowed && secret
      ? []
      : ['Values will be readable in Netlify by anyone who can see the site\u2019s settings']),
    context === 'dev'
      ? 'Netlify uses the new values the next time netlify dev runs'
      : 'Netlify applies the changes on the site\u2019s next deploy',
  ]

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {!credentialsValid ? (
        <>
          <ProviderCredentialPicker
            credential={credential}
            setCredential={(next) => {
              setCredential(next)
              setAccessError(null)
            }}
            orgId={organisation!.id}
            providerFilter="netlify"
            setDefault={!sync}
            disabled={loading}
          />
          {accessError && (
            <Alert variant="danger" icon size="sm">
              <div className="text-xs">{accessError}</div>
            </Alert>
          )}
        </>
      ) : (
        <>
          <SyncCredentialBar credential={credential} onChange={changeConnection} />

          <SyncSourceFields appId={appId} source={source} />

          <SyncFlowDivider />

          <SyncFormSection title="Destination">
            <div className="grid gap-4 sm:grid-cols-2">
              {teams.length > 1 && (
                <SyncCombobox
                  label="Team"
                  items={teams}
                  value={team}
                  onChange={handleTeamChange}
                  itemKey={(option) => option.id}
                  itemLabel={(option) => option.name}
                  itemDetail={(option) => option.slug}
                />
              )}
              {sites.length === 0 ? (
                <Alert variant="info" size="sm">
                  <div className="text-xs">
                    There are no sites in {team?.name ?? 'this team'} that these credentials can
                    see. Create one in Netlify, then try again.
                  </div>
                </Alert>
              ) : (
                <SyncCombobox
                  label="Site"
                  items={sites}
                  value={site}
                  onChange={handleSiteChange}
                  itemKey={(option) => option.id}
                  itemLabel={(option) => option.name}
                  itemDetail={(option) => option.url}
                />
              )}

              <div className="space-y-1.5">
                <SyncCombobox
                  label="Deploy context"
                  items={NETLIFY_CONTEXTS}
                  value={contextOption}
                  onChange={handleContextChange}
                  itemKey={(option) => option.id}
                  itemLabel={(option) => option.name}
                  itemDetail={(option) => option.description}
                />
                <p className="text-2xs text-neutral-500">
                  {contextOption?.description} Phase manages this context&apos;s values only; other
                  contexts keep theirs.
                </p>
              </div>
              {context === 'branch' && (
                <SyncTextField
                  label="Branch"
                  value={branch}
                  onChange={(value) => {
                    setBranch(value)
                    setConsentGiven(false)
                  }}
                  placeholder="staging"
                  required
                  maxLength={255}
                  error={branch && branchError}
                />
              )}
            </div>

            <Field className="space-y-1.5" disabled={!secretAllowed}>
              <Label className={SYNC_LABEL}>Store Phase secrets as Netlify secrets</Label>
              <div className="flex items-start gap-3">
                <ToggleSwitch
                  value={secretAllowed && secret}
                  disabled={!secretAllowed}
                  onToggle={() => {
                    setSecret(!secret)
                    setConsentGiven(false)
                  }}
                />
                <Description className="text-2xs text-neutral-500">
                  {secretAllowed
                    ? 'Secrets of the Secret and Sealed types become write-only secret values in Netlify, which fails a build if one appears in its output. Config secrets, and keys such as NEXT_PUBLIC_* and VITE_* that frameworks make public, stay plain. Netlify keeps a variable secret once it is.'
                    : "Netlify doesn't allow secret values for local development or for all deploy contexts."}
                </Description>
              </div>
            </Field>
          </SyncFormSection>

          {asksConsent && (
            <Alert variant="warning" size="sm">
              <label className="flex cursor-pointer items-start gap-2">
                {/* As tall as a line of text, to center the box on the first */}
                <span className="flex h-6 shrink-0 items-center">
                  <Checkbox checked={consentGiven} onChange={setConsentGiven} size="sm" />
                </span>
                <span className="block space-y-1">
                  <span className="block">
                    I understand that:
                    <Required />
                  </span>
                  {consentPoints.map((point) => (
                    <span key={point} className="flex gap-2 pl-1">
                      <span aria-hidden>•</span>
                      {point}
                    </span>
                  ))}
                </span>
              </label>
            </Alert>
          )}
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
