import { EnvironmentSyncType, EnvironmentType, ProviderCredentialsType } from '@/apollo/graphql'
import GetAppEnvironments from '@/graphql/queries/secrets/getAppEnvironments.gql'
import GetAppSyncStatus from '@/graphql/queries/syncing/getAppSyncStatus.gql'
import UpdateSyncSettings from '@/graphql/mutations/syncing/updateSync.gql'
import { normalizeSecretPath } from '@/utils/syncing/paths'
import { DocumentNode, useMutation, useQuery } from '@apollo/client'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'react-toastify'

/** A create mutation's variables: what the sync sends, the credentials it uses and its options */
export type SyncVariables = {
  envId: string
  path: string
  credentialId: string
  [option: string]: unknown
}

/** The options a sync was set up with, as the backend stores them */
export const storedOptions = (sync?: EnvironmentSyncType): Record<string, any> =>
  sync ? JSON.parse(sync.options) : {}

/** The environment and folder a sync sends: the sync's own, else the app's first environment */
export const useSyncSource = (appId: string, sync?: EnvironmentSyncType) => {
  const { data } = useQuery(GetAppEnvironments, { variables: { appId } })
  const environments: EnvironmentType[] = data?.appEnvironments ?? []

  const [envId, setEnvId] = useState<string | null>(sync?.environment.id ?? null)
  const [path, setPath] = useState(sync?.path ?? '/')

  const env = envId
    ? environments.find((environment) => environment.id === envId) ??
      // The sync's own, which the list leaves out for those who can't read environments
      (sync?.environment.id === envId ? sync.environment : null)
    : environments[0] ?? null

  // An existing sync, pointed at another environment or folder
  const moved =
    sync !== undefined &&
    env !== null &&
    (env.id !== sync.environment.id || normalizeSecretPath(path) !== normalizeSecretPath(sync.path))

  return { environments, env, setEnvId, path, setPath, moved }
}

export type SyncSource = ReturnType<typeof useSyncSource>

/** A service's settings, each as [in the form, stored] */
export type SyncSettings = [inForm: unknown, stored: unknown][]

export const settingsChanged = (settings: SyncSettings) =>
  settings.some(([inForm, stored]) => (inForm ?? null) !== (stored ?? null))

/**
 * Whether what a sync will change at its destination has to be agreed to: when it's set up, and
 * again when an edit sends it somewhere else or changes how it writes there
 */
export const consentNeeded = (
  sync: EnvironmentSyncType | undefined,
  credential: ProviderCredentialsType | null,
  settings: SyncSettings
) => sync === undefined || credential?.id !== sync.authentication?.id || settingsChanged(settings)

/** Whether saving would leave the sync as it is: its source, its credentials and its settings */
export const isUnchanged = (
  sync: EnvironmentSyncType | undefined,
  source: Pick<SyncSource, 'env' | 'path'>,
  credential: ProviderCredentialsType | null,
  settings: SyncSettings
) =>
  sync !== undefined &&
  // Null until the app's environments load
  (source.env === null || source.env.id === sync.environment.id) &&
  normalizeSecretPath(source.path) === normalizeSecretPath(sync.path) &&
  credential?.id === sync.authentication?.id &&
  !settingsChanged(settings)

/** For what a form lists from a service: asked for each time, as what credentials can see changes */
export const FRESH_LOOKUP = { fetchPolicy: 'network-only' } as const

/**
 * When editing, runs the form's credentials step once with the sync's own credentials, so
 * the form opens on its settings. Returns true until that's done.
 */
export const useOpenOnSettings = (
  sync: EnvironmentSyncType | undefined,
  checkCredentials: () => Promise<unknown>
) => {
  const [opening, setOpening] = useState(Boolean(sync?.authentication))
  const started = useRef(false)

  useEffect(() => {
    if (!opening || started.current) return
    started.current = true
    checkCredentials().finally(() => setOpening(false))
    // Runs once, with the sync's settings
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return opening
}

/** Creates a sync with the service's create mutation, or saves the changes to the one given */
export const useSaveSync = ({
  appId,
  sync,
  createMutation,
  closeModal,
}: {
  appId: string
  sync?: EnvironmentSyncType
  createMutation: DocumentNode
  closeModal: () => void
}) => {
  const refetchQueries = [{ query: GetAppSyncStatus, variables: { appId } }]
  // The form shows the error itself
  const context = { suppressGlobalErrorToast: true }
  const [create, { loading: creating }] = useMutation(createMutation, { context })
  const [update, { loading: updating }] = useMutation(UpdateSyncSettings, { context })

  const save = async (
    { envId, path, credentialId, ...options }: SyncVariables,
    settings: SyncSettings
  ) => {
    try {
      if (sync) {
        await update({
          variables: {
            syncId: sync.id,
            // Only what changed, so an unchanged source, credential or setting isn't checked again
            envId: envId === sync.environment.id ? undefined : envId,
            path: path === sync.path ? undefined : path,
            credentialId: credentialId === sync.authentication?.id ? undefined : credentialId,
            options: settingsChanged(settings) ? options : undefined,
          },
          refetchQueries,
        })
        toast.success('Saved sync settings')
      } else {
        await create({ variables: { envId, path, credentialId, ...options }, refetchQueries })
        toast.success('Created new Sync!')
        closeModal()
      }
      return true
    } catch (error: any) {
      toast.error(error.message)
      return false
    }
  }

  return { save, saving: creating || updating }
}
