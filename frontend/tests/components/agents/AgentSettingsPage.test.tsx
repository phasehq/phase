import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useLazyQuery, useMutation } from '@apollo/client'
import _sodium from 'libsodium-wrappers-sumo'
import { toast } from 'react-toastify'
import AgentSettingsPage from '@/app/[team]/agents/[agent]/settings/page'
import { AgentDetailContext, type AgentDetail } from '@/components/agents/AgentDetailContext'
import { KeyringContext } from '@/contexts/keyringContext'
import { organisationContext } from '@/contexts/organisationContext'
import { EnableAgentServerSideKeyManagementOp } from '@/graphql/mutations/agents/manageAgents.gql'
import { OrganisationKeyring, decryptAsymmetric } from '@/utils/crypto'
import { AgentKeyring, newAgentKeyring, wrapAgentKeyring } from '@/utils/crypto/agents'

jest.mock('@/graphql/mutations/agents/manageAgents.gql', () => ({
  EnableAgentServerSideKeyManagementOp: Symbol('EnableAgentServerSideKeyManagementOp'),
  UpdateAgentOp: Symbol('UpdateAgentOp'),
}))
jest.mock('@/graphql/queries/syncing/getServerKey.gql', () => ({
  GetServerKey: Symbol('GetServerKey'),
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useLazyQuery: jest.fn(),
  useMutation: jest.fn(),
}))
jest.mock('next/navigation', () => ({ useRouter: () => ({ replace: jest.fn() }) }))
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('@/contexts/keyringContext', () => ({
  KeyringContext: jest
    .requireActual<typeof React>('react')
    .createContext({ keyring: null, setKeyring: () => {} }),
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof React>('react')
    .createContext({ activeOrganisation: null }),
}))
// The screen is tested by itself. This one hands back what turning the setting on runs, and
// whether the page offers it.
let enableServerKeys: () => Promise<void>
let offered: boolean
jest.mock('@/components/agents/AgentSettings', () => ({
  AgentSettings: ({
    onEnableServerKeys,
    canEnableServerKeys,
  }: {
    onEnableServerKeys: () => Promise<void>
    canEnableServerKeys: boolean
  }) => {
    enableServerKeys = onEnableServerKeys
    offered = canEnableServerKeys
    return null
  },
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe("giving the server a copy of an Agent's key", () => {
  let container: HTMLDivElement
  let root: Root
  let member: OrganisationKeyring
  let agent: AgentKeyring
  let copy: string
  let server: { publicKey: string; privateKey: string }
  let getServerKey: jest.Mock
  let enable: jest.Mock

  beforeAll(async () => {
    await _sodium.ready
    const signing = _sodium.crypto_sign_keypair()
    member = {
      publicKey: _sodium.to_hex(signing.publicKey),
      privateKey: _sodium.to_hex(signing.privateKey),
      symmetricKey: '00'.repeat(32),
    }
    agent = await newAgentKeyring()
    copy = await wrapAgentKeyring(agent, member.publicKey)
    server = _sodium.crypto_kx_keypair('hex')
  })

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    getServerKey = jest.fn().mockResolvedValue({ data: { serverPublicKey: server.publicKey } })
    enable = jest.fn().mockResolvedValue({ data: {} })
    ;(useLazyQuery as jest.Mock).mockReturnValue([getServerKey])
    ;(useMutation as jest.Mock).mockImplementation((document) =>
      document === EnableAgentServerSideKeyManagementOp
        ? [enable, { loading: false }]
        : [jest.fn(), { loading: false }]
    )
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const mount = async (
    keyring: OrganisationKeyring | null,
    { globalAccess = true, canUpdate = true } = {}
  ) => {
    const detail = {
      team: 'acme',
      agent: {
        id: 'agent-1',
        name: 'Deploy bot',
        identityKey: agent.publicKey,
        wrappedKeyring: copy,
      },
      agentActive: true,
      permissions: { canUpdate, canDelete: false },
    } as unknown as AgentDetail
    const organisation = {
      id: 'org-1',
      role: { permissions: JSON.stringify({ permissions: {}, global_access: globalAccess }) },
    }
    await act(async () => {
      root.render(
        <organisationContext.Provider value={{ activeOrganisation: organisation } as never}>
          <KeyringContext.Provider value={{ keyring, setKeyring: () => {} }}>
            <AgentDetailContext.Provider value={detail}>
              <AgentSettingsPage />
            </AgentDetailContext.Provider>
          </KeyringContext.Provider>
        </organisationContext.Provider>
      )
    })
  }

  test('is offered only to a member whose role has global access', async () => {
    await mount(member)
    expect(offered).toBe(true)

    // Able to update the Agent, and holding its key, is not enough
    await mount(member, { globalAccess: false })
    expect(offered).toBe(false)

    await mount(member, { canUpdate: false })
    expect(offered).toBe(false)
  })

  test("the member's copy is opened and sealed to the server's key, for this Agent", async () => {
    await mount(member)

    await act(async () => enableServerKeys())

    expect(enable).toHaveBeenCalledTimes(1)
    const { variables } = enable.mock.calls[0][0]
    expect(Object.keys(variables).sort()).toEqual(['agentId', 'serverWrappedKeyring'])
    expect(variables.agentId).toBe('agent-1')
    expect(variables.serverWrappedKeyring).toMatch(/^ph:v1:[0-9a-f]{64}:/)
    // Only the server can open it, to the keyring the Agent was made with
    expect(
      JSON.parse(
        await decryptAsymmetric(variables.serverWrappedKeyring, server.privateKey, server.publicKey)
      )
    ).toEqual(agent)
    expect(variables.serverWrappedKeyring).not.toBe(copy)
    expect(toast.success).toHaveBeenCalledWith('Server-side key management turned on')
  })

  test('nothing is sent while the keyring is locked', async () => {
    await mount(null)

    await expect(enableServerKeys()).rejects.toThrow('Unlock your keyring to continue.')
    expect(getServerKey).not.toHaveBeenCalled()
    expect(enable).not.toHaveBeenCalled()
  })

  test("nothing is sent without the server's key", async () => {
    getServerKey.mockResolvedValue({ data: { serverPublicKey: null } })
    await mount(member)

    await expect(enableServerKeys()).rejects.toThrow('The server key is not available yet.')
    expect(enable).not.toHaveBeenCalled()
  })

  test('nothing is sent when the copy does not open with the keyring', async () => {
    const stranger = _sodium.crypto_sign_keypair()
    await mount({
      publicKey: _sodium.to_hex(stranger.publicKey),
      privateKey: _sodium.to_hex(stranger.privateKey),
      symmetricKey: '00'.repeat(32),
    })

    await expect(enableServerKeys()).rejects.toBeDefined()
    expect(enable).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
