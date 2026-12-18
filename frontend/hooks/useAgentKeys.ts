import { useContext, useEffect, useRef, useState } from 'react'
import { useApolloClient } from '@apollo/client'
import {
  AgentEnvironmentKeyInput,
  AgentHandlerInput,
  GetAgentKeyRecipientsQuery,
  GetAgentMeshQuery,
  GetEnvironmentKeyQuery,
  GetGlobalAccessUsersQuery,
  UpdateAgentHandlersOpMutation,
} from '@/apollo/graphql'
import { KeyringContext } from '@/contexts/keyringContext'
import { UpdateAgentHandlersOp } from '@/graphql/mutations/agents/manageAgents.gql'
import { GetAgentKeyRecipients } from '@/graphql/queries/agents/getAgentKeyRecipients.gql'
import { GetAgentMesh } from '@/graphql/queries/agents/getAgentMesh.gql'
import { GetGlobalAccessUsers } from '@/graphql/queries/organisation/getGlobalAccessUsers.gql'
import { GetEnvironmentKey } from '@/graphql/queries/secrets/getEnvironmentKey.gql'
import { userHasPermission } from '@/utils/access/permissions'
import { unwrapEnvSecretsForUser } from '@/utils/crypto'
import {
  newAgentKeyring,
  unwrapAgentKeyring,
  wrapAgentKeyring,
  wrapEnvSecretsForAgent,
} from '@/utils/crypto/agents'

const KEYRING_LOCKED = 'Unlock your keyring to continue.'
const QUIET = { context: { suppressGlobalErrorToast: true } }

/** Makes a new Agent's key, with a copy for the member and for each member with global access. */
export function useNewAgentKeys() {
  const client = useApolloClient()
  const { keyring } = useContext(KeyringContext)

  return async (
    organisationId: string
  ): Promise<{ identityKey: string; handlers: AgentHandlerInput[] }> => {
    if (!keyring) throw new Error(KEYRING_LOCKED)
    const agentKeyring = await newAgentKeyring()
    const { data } = await client.query<GetGlobalAccessUsersQuery>({
      query: GetGlobalAccessUsers,
      variables: { organisationId },
      fetchPolicy: 'network-only',
    })
    const handlers: AgentHandlerInput[] = []
    for (const member of data?.organisationGlobalAccessUsers ?? []) {
      const identityKey = member?.self ? keyring.publicKey : member?.identityKey
      if (member && identityKey)
        handlers.push({
          memberId: member.id,
          wrappedKeyring: await wrapAgentKeyring(agentKeyring, identityKey),
        })
    }
    return { identityKey: agentKeyring.publicKey, handlers }
  }
}

/** With an `id`, the keys wrapped for the Agent carry it as `agentId`. */
export type AgentKeyRecipient = { id?: string; identityKey: string }

/** Wraps the member's own keys for an app's environments, for Agents to read its secrets with. */
export function useAgentEnvironmentKeys() {
  const client = useApolloClient()
  const { keyring } = useContext(KeyringContext)
  const [wrapping, setWrapping] = useState(false)

  const wrap = async (
    appId: string,
    environmentIds: string[],
    agents: AgentKeyRecipient[]
  ): Promise<AgentEnvironmentKeyInput[]> => {
    if (!keyring) throw new Error(KEYRING_LOCKED)
    const keys = await Promise.all(
      environmentIds.map(async (environmentId) => {
        const { data } = await client.query<GetEnvironmentKeyQuery>({
          query: GetEnvironmentKey,
          variables: { envId: environmentId, appId },
          fetchPolicy: 'network-only',
        })
        const own = data?.environmentKeys?.[0]
        if (!own) throw new Error('You can give an Agent only the environments you can access.')
        const { seed, salt, publicKey } = await unwrapEnvSecretsForUser(
          own.wrappedSeed,
          own.wrappedSalt,
          keyring
        )
        return Promise.all(
          agents.map(async ({ id, identityKey }) => ({
            ...(id ? { agentId: id } : {}),
            environmentId,
            identityKey: publicKey,
            ...(await wrapEnvSecretsForAgent({ seed, salt }, identityKey)),
          }))
        )
      })
    )
    return keys.flat()
  }

  const whileWrapping = async <T>(work: () => Promise<T>) => {
    setWrapping(true)
    try {
      return await work()
    } finally {
      setWrapping(false)
    }
  }

  return {
    wrapping,
    wrapEnvironmentKeys: (appId: string, environmentIds: string[], agents: AgentKeyRecipient[]) =>
      whileWrapping(() => wrap(appId, environmentIds, agents)),
    /** For every Agent whose Workflows hold the Connection, as far as the member can see them. */
    wrapConnectionEnvironmentKeys: (
      organisationId: string,
      connectionId: string,
      appId: string,
      environmentIds: string[]
    ) =>
      whileWrapping(async () => {
        const { data } = await client.query<GetAgentMeshQuery>({
          query: GetAgentMesh,
          variables: { organisationId },
          fetchPolicy: 'network-only',
        })
        const agents = new Map<string, AgentKeyRecipient>()
        for (const workflow of data?.agentWorkflows ?? [])
          if (workflow?.grants.some((grant) => grant.connection.id === connectionId))
            agents.set(workflow.agent.id, workflow.agent)
        return agents.size ? wrap(appId, environmentIds, Array.from(agents.values())) : []
      }),
  }
}

/**
 * Shares the Agent keys the member holds, as service account handlers are kept: for each such
 * Agent, a copy for every member the server says should hold one, sent in one call that replaces
 * the stored copies. Returns the Agents whose copy the member holds but cannot open.
 */
export function useUpdateAgentHandlers() {
  const client = useApolloClient()
  const { keyring } = useContext(KeyringContext)

  return async (
    organisationId: string,
    { quiet = false }: { quiet?: boolean } = {}
  ): Promise<{ skipped: string[] }> => {
    if (!keyring) throw new Error(KEYRING_LOCKED)
    const { data } = await client.query<GetAgentKeyRecipientsQuery>({
      query: GetAgentKeyRecipients,
      variables: { organisationId },
      fetchPolicy: 'network-only',
      ...(quiet ? QUIET : {}),
    })
    const handlers: AgentHandlerInput[] = []
    const skipped: string[] = []
    for (const agent of data?.agents ?? []) {
      if (!agent?.wrappedKeyring || agent.keyRecipients.length === 0) continue
      try {
        const agentKeyring = await unwrapAgentKeyring(
          agent.wrappedKeyring,
          keyring,
          agent.identityKey
        )
        // Every copy or none: the server takes only the whole set
        const copies = await Promise.all(
          agent.keyRecipients.map(async (recipient) => ({
            agentId: agent.id,
            memberId: recipient.id,
            wrappedKeyring: await wrapAgentKeyring(agentKeyring, recipient.identityKey),
          }))
        )
        handlers.push(...copies)
      } catch {
        skipped.push(agent.id)
      }
    }
    if (handlers.length > 0) {
      const { data: result } = await client.mutate<UpdateAgentHandlersOpMutation>({
        mutation: UpdateAgentHandlersOp,
        variables: { organisationId, handlers },
        ...(quiet ? QUIET : {}),
      })
      if (!result?.updateAgentHandlers?.ok) throw new Error('The Agent keys could not be shared')
    }
    return { skipped }
  }
}

type OrganisationAccess = { id: string; role?: { permissions?: string | null } | null }

/**
 * Once per load, gives a copy of each Agent key the member holds to the members the server says
 * lack one, such as a member made an Admin through the API. Never blocks the page.
 */
export function useShareMissingAgentKeys(organisation: OrganisationAccess | null | undefined) {
  const client = useApolloClient()
  const { keyring } = useContext(KeyringContext)
  const updateAgentHandlers = useUpdateAgentHandlers()
  const checked = useRef<string | null>(null)
  const organisationId = organisation?.id
  const permissions = organisation?.role?.permissions
  const canShare =
    !!permissions &&
    userHasPermission(permissions, 'AgentMemberships', 'create') &&
    userHasPermission(permissions, 'Agents', 'update')

  useEffect(() => {
    if (!organisationId || checked.current === organisationId || !keyring || !canShare) return
    checked.current = organisationId
    const share = async () => {
      const { data } = await client.query<GetAgentKeyRecipientsQuery>({
        query: GetAgentKeyRecipients,
        variables: { organisationId },
        fetchPolicy: 'network-only',
        ...QUIET,
      })
      const missing = (data?.agents ?? []).some(
        (agent) => agent?.wrappedKeyring && agent.missingKeyCopies > 0
      )
      if (!missing) return
      const { skipped } = await updateAgentHandlers(organisationId, { quiet: true })
      if (skipped.length > 0)
        console.error(`Your copy of the key of these Agents cannot be used: ${skipped.join(', ')}`)
    }
    share().catch((error) => console.error('The Agent keys could not be shared', error))
  }, [client, keyring, organisationId, canShare, updateAgentHandlers])
}
