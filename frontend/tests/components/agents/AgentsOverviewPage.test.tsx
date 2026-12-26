import React, { act, Suspense } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useQuery } from '@apollo/client'
import AgentsOverviewPage from '@/app/[team]/agents/page'
import { GetAgents } from '@/graphql/queries/agents/getAgents.gql'
import type { MeshModel } from '@/components/agents/AgentMeshUtils'

jest.mock('@/graphql/queries/agents/getAgents.gql', () => ({ GetAgents: Symbol('GetAgents') }))
jest.mock('@/graphql/queries/agents/getAgentMesh.gql', () => ({
  GetAgentMesh: Symbol('GetAgentMesh'),
}))
jest.mock('@/graphql/queries/agents/getAgentAssets.gql', () => ({
  GetAgentAssets: Symbol('GetAgentAssets'),
}))
jest.mock('@/graphql/queries/agents/getAgentRequestMesh.gql', () => ({
  GetAgentRequestMesh: Symbol('GetAgentRequestMesh'),
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useQuery: jest.fn(),
}))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@/contexts/organisationContext', () => {
  const activeOrganisation = {
    id: 'org-1',
    memberId: 'member-1',
    role: {
      permissions: JSON.stringify({
        permissions: { Agents: ['read'] },
        app_permissions: {},
        agent_permissions: { AgentTokens: ['create'] },
        global_access: false,
      }),
    },
  }
  return {
    mockActiveOrganisation: activeOrganisation,
    organisationContext: jest
      .requireActual<typeof React>('react')
      .createContext({ activeOrganisation }),
  }
})
jest.mock('@/components/agents/AgentDialogs', () => ({ CreateAgentDialog: () => null }))
let mockModel: MeshModel | undefined
let mockPermissions: Record<string, boolean> | undefined
jest.mock('@/components/agents/AgentMesh', () => ({
  AgentMesh: ({
    model,
    permissions,
  }: {
    model: MeshModel
    permissions: Record<string, boolean>
  }) => {
    mockModel = model
    mockPermissions = permissions
    return null
  },
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('the Agents overview', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    mockModel = undefined
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  test("gives each Agent's card who holds its key, for the token dialog", async () => {
    ;(useQuery as jest.Mock).mockImplementation((document) =>
      document === GetAgents
        ? {
            data: {
              agents: [
                {
                  id: 'agent-1',
                  name: 'Deploy bot',
                  harnessType: 'CODEX',
                  status: 'ACTIVE',
                  lastSeenAt: null,
                  viewerWorkflowIds: ['workflow-1'],
                  identityKey: 'a'.repeat(64),
                  serverSideKeyManagementEnabled: false,
                  wrappedKeyring: 'ph:v1:my-copy',
                },
                {
                  id: 'agent-2',
                  name: 'Review bot',
                  harnessType: 'CODEX',
                  status: 'ACTIVE',
                  lastSeenAt: null,
                  viewerWorkflowIds: ['workflow-2'],
                  identityKey: 'b'.repeat(64),
                  serverSideKeyManagementEnabled: true,
                  wrappedKeyring: null,
                },
              ],
            },
            loading: false,
          }
        : { data: { agentWorkflows: [] }, loading: false }
    )

    await act(async () => {
      root.render(
        <Suspense fallback={null}>
          <AgentsOverviewPage params={Promise.resolve({ team: 'acme' })} />
        </Suspense>
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(
      mockModel!.agents.map((agent) => [
        agent.id,
        agent.canMintToken,
        agent.identityKey,
        agent.wrappedKeyring,
        agent.serverSideKeyManagementEnabled,
      ])
    ).toEqual([
      ['agent-1', true, 'a'.repeat(64), 'ph:v1:my-copy', false],
      ['agent-2', true, 'b'.repeat(64), null, true],
    ])
  })

  test('lets a connector open its grant only for a member who may update Workflows and read Connections', async () => {
    const organisation = jest.requireMock('@/contexts/organisationContext').mockActiveOrganisation
    const original = organisation.role.permissions
    const agents = [
      {
        id: 'agent-1',
        name: 'Deploy bot',
        harnessType: 'CODEX',
        status: 'ACTIVE',
        lastSeenAt: null,
        viewerWorkflowIds: [],
        identityKey: null,
      },
    ]
    ;(useQuery as jest.Mock).mockImplementation((document) =>
      document === GetAgents
        ? { data: { agents }, loading: false }
        : { data: { agentWorkflows: [] }, loading: false }
    )
    const permissionsWith = async (
      permissions: Record<string, string[]>,
      agentPermissions: Record<string, string[]>
    ) => {
      organisation.role.permissions = JSON.stringify({
        permissions: { Agents: ['read'], ...permissions },
        app_permissions: {},
        agent_permissions: agentPermissions,
        global_access: false,
      })
      await act(async () => {
        root.render(
          <Suspense fallback={null}>
            <AgentsOverviewPage params={Promise.resolve({ team: 'acme' })} />
          </Suspense>
        )
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      return mockPermissions!
    }

    try {
      expect((await permissionsWith({}, {})).canManageGrants).toBe(false)
      expect((await permissionsWith({}, { AgentWorkflows: ['update'] })).canManageGrants).toBe(
        false
      )
      const full = await permissionsWith(
        { AgentConnections: ['read'], IntegrationCredentials: ['read'] },
        { AgentWorkflows: ['update'] }
      )
      expect(full.canManageGrants).toBe(true)
      expect(full.canReadCredentials).toBe(true)
    } finally {
      organisation.role.permissions = original
    }
  })
})
