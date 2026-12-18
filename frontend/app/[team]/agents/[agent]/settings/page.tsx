'use client'

import { useContext } from 'react'
import { useLazyQuery, useMutation } from '@apollo/client'
import { useRouter } from 'next/navigation'
import { toast } from 'react-toastify'
import {
  EnableAgentServerSideKeyManagementOp,
  UpdateAgentOp,
} from '@/graphql/mutations/agents/manageAgents.gql'
import { GetServerKey } from '@/graphql/queries/syncing/getServerKey.gql'
import { KeyringContext } from '@/contexts/keyringContext'
import { organisationContext } from '@/contexts/organisationContext'
import { userHasGlobalAccess } from '@/utils/access/permissions'
import { unwrapAgentKeyring, wrapAgentKeyringForServer } from '@/utils/crypto/agents'
import { toastUnhandledError } from '@/utils/errors'
import { agentPath, agentsPath } from '@/utils/agents/routes'
import { AgentSettings } from '@/components/agents/AgentSettings'
import { useAgentDetail } from '@/components/agents/AgentDetailContext'

/** The Agent's details, what Phase keeps from its model, how its credentials are kept, and the switches that stop it. */
export default function AgentSettingsPage() {
  const router = useRouter()
  const {
    team,
    agent,
    agentActive,
    permissions: { canUpdate, canDelete },
  } = useAgentDetail()
  const { keyring } = useContext(KeyringContext)
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const [updateAgent, { loading: updating }] = useMutation(UpdateAgentOp)
  const [getServerKey] = useLazyQuery(GetServerKey)
  const [enableServerKeys] = useMutation(EnableAgentServerSideKeyManagementOp)

  const toggleStatus = async () => {
    try {
      await updateAgent({
        variables: { agentId: agent.id, status: agentActive ? 'disabled' : 'active' },
        refetchQueries: ['GetAgentDetail', 'GetAgents'],
        awaitRefetchQueries: true,
      })
      toast.success(agentActive ? 'Agent disabled' : 'Agent enabled')
    } catch (mutationError) {
      toastUnhandledError(mutationError, 'The operation failed')
    }
  }

  const toggleFormats = async () => {
    const on = !agent.detectCredentialFormats
    try {
      await updateAgent({ variables: { agentId: agent.id, detectCredentialFormats: on } })
      toast.success(`Known credential formats turned ${on ? 'on' : 'off'}`)
    } catch (mutationError) {
      toastUnhandledError(mutationError, 'The operation failed')
    }
  }

  const enableServerKeyManagement = async () => {
    if (!keyring) throw new Error('Unlock your keyring to continue.')
    const { data } = await getServerKey()
    if (!data?.serverPublicKey) throw new Error('The server key is not available yet.')
    await enableServerKeys({
      variables: {
        agentId: agent.id,
        serverWrappedKeyring: await wrapAgentKeyringForServer(
          await unwrapAgentKeyring(agent.wrappedKeyring, keyring, agent.identityKey),
          data.serverPublicKey
        ),
      },
    })
    toast.success('Server-side key management turned on')
  }

  return (
    <AgentSettings
      agent={agent}
      active={agentActive}
      canUpdate={canUpdate}
      canDelete={canDelete}
      canEnableServerKeys={canUpdate && !!userHasGlobalAccess(organisation?.role?.permissions)}
      updating={updating}
      logsHref={agentPath(team, agent.id, 'logs')}
      onToggleStatus={toggleStatus}
      onToggleFormats={toggleFormats}
      onEnableServerKeys={enableServerKeyManagement}
      onDeleted={() => router.replace(agentsPath(team, 'all'))}
    />
  )
}
