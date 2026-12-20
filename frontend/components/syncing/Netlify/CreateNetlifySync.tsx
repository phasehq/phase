import GetNetlifySites from '@/graphql/queries/syncing/netlify/getSites.gql'
import GetAppSyncStatus from '@/graphql/queries/syncing/getAppSyncStatus.gql'
import GetAppEnvironments from '@/graphql/queries/secrets/getAppEnvironments.gql'
import CreateNewNetlifySync from '@/graphql/mutations/syncing/netlify/createNetlifySync.gql'
import { useLazyQuery, useMutation, useQuery } from '@apollo/client'
import { Fragment, useContext, useEffect, useState } from 'react'
import { Combobox, Listbox, RadioGroup, Transition } from '@headlessui/react'
import clsx from 'clsx'
import { FaAngleDoubleDown, FaChevronDown, FaCircle, FaDotCircle } from 'react-icons/fa'
import { SiNetlify } from 'react-icons/si'
import { toast } from 'react-toastify'
import {
  EnvironmentType,
  NetlifySiteType,
  NetlifyTeamType,
  ProviderCredentialsType,
} from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import { Input } from '@/components/common/Input'
import { Alert } from '@/components/common/Alert'
import { ToggleSwitch } from '@/components/common/ToggleSwitch'
import { organisationContext } from '@/contexts/organisationContext'
import {
  NETLIFY_BRANCH_REGEX,
  NETLIFY_CONTEXTS,
  netlifyContextPhrase,
  netlifySecretAllowed,
} from '@/utils/syncing/netlify'
import { ProviderCredentialPicker } from '../ProviderCredentialPicker'
import { SyncPathInput } from '@/components/syncing/SyncPathInput'

type SelectOption = { id: string; name: string; description?: string }

const Select = (props: {
  label: string
  value: string
  options: SelectOption[]
  onChange: (id: string) => void
}) => {
  const selected = props.options.find((option) => option.id === props.value)

  return (
    <Listbox value={props.value} onChange={props.onChange}>
      {({ open }) => (
        <div className="relative">
          <Listbox.Label as={Fragment}>
            <label className="block text-neutral-500 text-sm mb-2">{props.label}</label>
          </Listbox.Label>
          <Listbox.Button as={Fragment}>
            <div
              className={clsx(
                'px-2 py-1.5 flex items-center justify-between cursor-pointer bg-zinc-100 dark:bg-zinc-800/60 text-zinc-800 dark:text-white text-sm border border-neutral-500/20 focus:outline outline-emerald-500',
                open ? 'rounded-t-md' : 'rounded-md'
              )}
            >
              {selected?.name}
              <FaChevronDown
                className={clsx(
                  'transition-transform ease duration-300 text-neutral-500 text-xs',
                  open ? 'rotate-180' : 'rotate-0'
                )}
              />
            </div>
          </Listbox.Button>
          <Listbox.Options>
            <div className="bg-zinc-100 w-full dark:bg-zinc-800 p-1.5 rounded-b-md shadow-2xl absolute z-20 space-y-1 border border-t-0 border-neutral-500/20 max-h-72 overflow-y-auto">
              {props.options.map((option) => (
                <Listbox.Option key={option.id} value={option.id} as={Fragment}>
                  {({ active }) => (
                    <div
                      className={clsx(
                        'flex items-baseline justify-between gap-4 px-2 py-1.5 cursor-pointer rounded-md',
                        active && 'bg-zinc-200 dark:bg-zinc-700'
                      )}
                    >
                      <span className="text-sm font-medium text-black dark:text-white">
                        {option.name}
                      </span>
                      {option.description && (
                        <span className="text-2xs text-neutral-500 text-right">
                          {option.description}
                        </span>
                      )}
                    </div>
                  )}
                </Listbox.Option>
              ))}
            </div>
          </Listbox.Options>
        </div>
      )}
    </Listbox>
  )
}

export const CreateNetlifySync = (props: { appId: string; closeModal: () => void }) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const { appId, closeModal } = props

  const { data: appEnvsData } = useQuery(GetAppEnvironments, { variables: { appId } })
  const [getNetlifySites, { loading }] = useLazyQuery(GetNetlifySites, {
    fetchPolicy: 'network-only',
  })
  const [createSync, { loading: creating }] = useMutation(CreateNewNetlifySync)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(null)
  const [accessError, setAccessError] = useState<string | null>(null)
  const [teams, setTeams] = useState<NetlifyTeamType[]>([])
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [team, setTeam] = useState<NetlifyTeamType | null>(null)
  const [site, setSite] = useState<NetlifySiteType | null>(null)
  const [siteQuery, setSiteQuery] = useState('')
  const [context, setContext] = useState('production')
  const [branch, setBranch] = useState('')
  const [secret, setSecret] = useState(false)

  const [phaseEnv, setPhaseEnv] = useState<EnvironmentType | null>(null)
  const [path, setPath] = useState('/')
  const [consentGiven, setConsentGiven] = useState(false)

  useEffect(() => {
    if (appEnvsData?.appEnvironments.length > 0) setPhaseEnv(appEnvsData.appEnvironments[0])
  }, [appEnvsData])

  const sites = (team?.sites ?? []).filter(Boolean) as NetlifySiteType[]
  const filteredSites =
    siteQuery === ''
      ? sites
      : sites.filter((s) => s.name.toLowerCase().includes(siteQuery.toLowerCase()))

  const secretAllowed = netlifySecretAllowed(context)
  const branchError =
    context === 'branch' && !NETLIFY_BRANCH_REGEX.test(branch.trim())
      ? 'Enter the name of the branch, such as staging, or a prefix such as release/*.'
      : null
  const phrase = netlifyContextPhrase(context, branch.trim())

  const selectTeam = (next: NetlifyTeamType | null) => {
    setTeam(next)
    setSite(null)
    setSiteQuery('')
    setConsentGiven(false)
  }

  const selectContext = (next: string) => {
    setContext(next)
    if (!netlifySecretAllowed(next)) setSecret(false)
    setConsentGiven(false)
  }

  const handleSubmit = async (e: { preventDefault: () => void }) => {
    e.preventDefault()
    if (loading || creating) return

    if (!credentialsValid) {
      if (!credential) {
        toast.error('Please select credentials to use for this sync')
        return
      }
      setAccessError(null)
      const { data, error } = await getNetlifySites({
        variables: { credentialId: credential.id },
      })
      if (error || !data) {
        setAccessError(error?.message ?? 'Could not reach Netlify.')
        return
      }
      const found = (data.netlifySites ?? []).filter(Boolean) as NetlifyTeamType[]
      setTeams(found)
      selectTeam(found.find((option) => option.sites?.length) ?? found[0] ?? null)
      setCredentialsValid(true)
      return
    }

    if (!site) {
      toast.error('Choose a Netlify site')
      return
    }
    if (branchError) {
      toast.error(branchError)
      return
    }

    try {
      await createSync({
        variables: {
          envId: phaseEnv?.id,
          path,
          credentialId: credential!.id,
          siteId: site.id,
          context,
          branch: context === 'branch' ? branch.trim() : null,
          secret: secretAllowed && secret,
        },
        refetchQueries: [{ query: GetAppSyncStatus, variables: { appId } }],
      })
      toast.success('Created new Sync!')
      closeModal()
    } catch (error: any) {
      toast.error(error.message ?? 'Failed to create sync')
    }
  }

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
    <div className="space-y-6">
      <div>
        <div className="text-sm font-semibold text-black dark:text-white flex items-center gap-2">
          <SiNetlify className="text-[#05BDBA]" />
          Netlify
        </div>
        <div className="text-neutral-500 text-2xs">
          Sync an environment with a Netlify site&apos;s environment variables.
        </div>
      </div>

      <form onSubmit={handleSubmit}>
        {!credentialsValid && (
          <div className="space-y-4">
            <div className="font-medium text-black dark:text-white">
              Step 1: Choose authentication credentials
            </div>
            <ProviderCredentialPicker
              credential={credential}
              setCredential={(cred) => {
                setCredential(cred)
                setAccessError(null)
              }}
              orgId={organisation!.id}
              providerFilter="netlify"
              setDefault={true}
            />
            {accessError && (
              <Alert variant="danger" icon size="sm">
                <div className="text-xs">{accessError}</div>
              </Alert>
            )}
          </div>
        )}

        {credentialsValid && (
          <div className="space-y-6">
            <div className="space-y-4">
              <RadioGroup value={phaseEnv} onChange={setPhaseEnv}>
                <RadioGroup.Label as={Fragment}>
                  <label className="block text-neutral-500 text-sm mb-2">Phase Environment</label>
                </RadioGroup.Label>
                <div className="flex flex-wrap items-center gap-2">
                  {appEnvsData.appEnvironments.map((env: EnvironmentType) => (
                    <RadioGroup.Option key={env.id} value={env} as={Fragment}>
                      {({ active, checked }) => (
                        <div
                          className={clsx(
                            'flex items-center gap-2 py-1 px-2 cursor-pointer bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 rounded-full capitalize text-zinc-900 dark:text-zinc-100',
                            active && 'border-zinc-300 dark:border-zinc-700',
                            checked && 'bg-zinc-200 dark:bg-zinc-700'
                          )}
                        >
                          {checked ? <FaDotCircle className="text-emerald-500" /> : <FaCircle />}
                          <span>{env.name}</span>
                        </div>
                      )}
                    </RadioGroup.Option>
                  ))}
                </div>
              </RadioGroup>

              <SyncPathInput appId={appId} env={phaseEnv} path={path} setPath={setPath} />
            </div>

            <div className="flex justify-between items-center gap-4 py-4">
              <div className="border-b border-neutral-500/40 w-full"></div>
              <FaAngleDoubleDown className="shrink-0 text-neutral-500 text-xl" />
              <div className="border-b border-neutral-500/40 w-full"></div>
            </div>

            <div className="space-y-4">
              {teams.length > 1 && (
                <Select
                  label="Netlify team"
                  value={team?.id ?? ''}
                  options={teams}
                  onChange={(id) =>
                    id !== team?.id && selectTeam(teams.find((option) => option.id === id) ?? null)
                  }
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
                <div className="relative">
                  <Combobox
                    as="div"
                    value={site}
                    onChange={(next: NetlifySiteType | null) => {
                      setSite(next)
                      setSiteQuery('')
                      setConsentGiven(false)
                    }}
                  >
                    {({ open }) => (
                      <>
                        <div className="space-y-2">
                          <Combobox.Label as={Fragment}>
                            <label className="block text-neutral-500 text-sm">
                              Netlify site<span className="text-red-500 ml-1">*</span>
                            </label>
                          </Combobox.Label>
                          <div className="w-full relative flex items-center">
                            <Combobox.Input
                              className="w-full"
                              onChange={(event) => setSiteQuery(event.target.value)}
                              required
                              displayValue={(option: NetlifySiteType) => option?.name ?? ''}
                              placeholder="Search sites..."
                            />
                            <div className="absolute inset-y-0 right-2 flex items-center">
                              <Combobox.Button>
                                <FaChevronDown
                                  className={clsx(
                                    'text-neutral-500 transform transition ease cursor-pointer',
                                    open ? 'rotate-180' : 'rotate-0'
                                  )}
                                />
                              </Combobox.Button>
                            </div>
                          </div>
                        </div>
                        <Transition
                          enter="transition duration-100 ease-out"
                          enterFrom="transform scale-95 opacity-0"
                          enterTo="transform scale-100 opacity-100"
                          leave="transition duration-75 ease-out"
                          leaveFrom="transform scale-100 opacity-100"
                          leaveTo="transform scale-95 opacity-0"
                        >
                          <Combobox.Options as={Fragment}>
                            <div className="bg-zinc-300 dark:bg-zinc-800 p-2 rounded-b-md shadow-2xl z-20 absolute max-h-60 overflow-y-auto w-full border border-t-none border-neutral-500/20 divide-y divide-neutral-500/20">
                              {filteredSites.length === 0 ? (
                                <div className="p-2 text-sm text-neutral-500">No sites found.</div>
                              ) : (
                                filteredSites.map((option) => (
                                  <Combobox.Option as="div" key={option.id} value={option}>
                                    {({ active }) => (
                                      <div
                                        className={clsx(
                                          'flex flex-col p-2 cursor-pointer rounded-md w-full',
                                          active && 'bg-zinc-400 dark:bg-zinc-700'
                                        )}
                                      >
                                        <div className="font-semibold text-black dark:text-white">
                                          {option.name}
                                        </div>
                                        {option.url && (
                                          <div className="text-neutral-500 text-xs">
                                            {option.url}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </Combobox.Option>
                                ))
                              )}
                            </div>
                          </Combobox.Options>
                        </Transition>
                      </>
                    )}
                  </Combobox>
                </div>
              )}

              <div className="space-y-2">
                <Select
                  label="Deploy context"
                  value={context}
                  options={NETLIFY_CONTEXTS}
                  onChange={selectContext}
                />
                <p className="text-neutral-500 text-2xs">
                  {NETLIFY_CONTEXTS.find((option) => option.id === context)?.description} Phase
                  manages this context&apos;s values only; other contexts keep theirs.
                </p>
              </div>

              {context === 'branch' && (
                <div className="space-y-2">
                  <Input
                    value={branch}
                    setValue={(value) => {
                      setBranch(value)
                      setConsentGiven(false)
                    }}
                    label="Branch"
                    placeholder="staging"
                    required
                    maxLength={255}
                  />
                  {branch && branchError && <p className="text-red-500 text-xs">{branchError}</p>}
                </div>
              )}

              <div className="flex items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="font-medium text-sm text-black dark:text-white">
                    Store Phase secrets as Netlify secrets
                  </div>
                  <div className="text-neutral-500 text-2xs">
                    {secretAllowed
                      ? 'Secrets of the Secret and Sealed types become write-only secret values in Netlify, which fails a build if one appears in its output. Config secrets, and keys such as NEXT_PUBLIC_* and VITE_* that frameworks make public, stay plain. Netlify keeps a variable secret once it is.'
                      : "Netlify doesn't allow secret values for local development or for all deploy contexts."}
                  </div>
                </div>
                <div className="shrink-0">
                  <ToggleSwitch
                    value={secretAllowed && secret}
                    disabled={!secretAllowed}
                    onToggle={() => {
                      setSecret(!secret)
                      setConsentGiven(false)
                    }}
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        {credentialsValid && (
          <div className="pt-8">
            <Alert variant="info" size="sm">
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={consentGiven}
                  onChange={(e) => setConsentGiven(e.target.checked)}
                  className="accent-emerald-500 mt-1"
                />
                <span className="block space-y-1">
                  <span className="block">
                    I understand that:<span className="text-red-500 ml-0.5">*</span>
                  </span>
                  {consentPoints.map((point) => (
                    <span key={point} className="flex gap-2 pl-1">
                      <span aria-hidden="true">•</span>
                      {point}
                    </span>
                  ))}
                </span>
              </label>
            </Alert>
          </div>
        )}

        <div className="flex items-center justify-between pt-8">
          <div>
            {credentialsValid && (
              <Button
                variant="secondary"
                type="button"
                onClick={() => {
                  setCredentialsValid(false)
                  setConsentGiven(false)
                }}
              >
                Back
              </Button>
            )}
          </div>
          <Button
            isLoading={loading || creating}
            variant="primary"
            type="submit"
            disabled={credentialsValid ? !consentGiven || !site || !!branchError : !credential}
          >
            {credentialsValid ? 'Create' : 'Next'}
          </Button>
        </div>
      </form>
    </div>
  )
}
