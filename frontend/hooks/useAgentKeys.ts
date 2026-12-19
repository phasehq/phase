import { useContext, useState } from 'react'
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
import { unwrapEnvSecretsForUser } from '@/utils/crypto'
import {
  newAgentKeyring,
  unwrapAgentKeyring,
  wrapAgentKeyring,
  wrapEnvSecretsForAgent,
} from '@/utils/crypto/agents'

const KEYRING_LOCKED = 'Unlock your keyring to continue.'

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
 * Shares the Agent keys the member holds: for each such Agent, a copy for every member the server
 * says should hold one, in one call per Agent that replaces its copies. Returns the Agents whose
 * copy the member holds but cannot open.
 */
export function useUpdateAgentHandlers() {
  const client = useApolloClient()
  const { keyring } = useContext(KeyringContext)

  return async (organisationId: string): Promise<{ skipped: string[] }> => {
    if (!keyring) throw new Error(KEYRING_LOCKED)
    const { data } = await client.query<GetAgentKeyRecipientsQuery>({
      query: GetAgentKeyRecipients,
      variables: { organisationId },
      fetchPolicy: 'network-only',
    })
    const skipped: string[] = []
    for (const agent of data?.agents ?? []) {
      if (!agent?.wrappedKeyring || agent.keyRecipients.length === 0) continue
      let handlers: AgentHandlerInput[]
      try {
        const agentKeyring = await unwrapAgentKeyring(
          agent.wrappedKeyring,
          keyring,
          agent.identityKey
        )
        handlers = await Promise.all(
          agent.keyRecipients.map(async (recipient) => ({
            agentId: agent.id,
            memberId: recipient.id,
            wrappedKeyring: await wrapAgentKeyring(agentKeyring, recipient.identityKey),
          }))
        )
      } catch {
        skipped.push(agent.id)
        continue
      }
      const { data: result } = await client.mutate<UpdateAgentHandlersOpMutation>({
        mutation: UpdateAgentHandlersOp,
        variables: { organisationId, handlers },
      })
      if (!result?.updateAgentHandlers?.ok) throw new Error('The Agent keys could not be shared')
    }
    return { skipped }
  }
}
