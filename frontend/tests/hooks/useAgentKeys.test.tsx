import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import _sodium from 'libsodium-wrappers-sumo'

const mockQuery = jest.fn()
const mockMutate = jest.fn()

jest.mock('@/graphql/queries/agents/getAgentMesh.gql', () => ({ GetAgentMesh: 'GetAgentMesh' }))
jest.mock('@/graphql/queries/agents/getAgentKeyRecipients.gql', () => ({
  GetAgentKeyRecipients: 'GetAgentKeyRecipients',
}))
jest.mock('@/graphql/mutations/agents/manageAgents.gql', () => ({
  UpdateAgentHandlersOp: 'UpdateAgentHandlersOp',
}))
jest.mock('@/graphql/queries/organisation/getGlobalAccessUsers.gql', () => ({
  GetGlobalAccessUsers: 'GetGlobalAccessUsers',
}))
jest.mock('@/graphql/queries/secrets/getEnvironmentKey.gql', () => ({
  GetEnvironmentKey: 'GetEnvironmentKey',
}))
jest.mock('@apollo/client', () => ({
  useApolloClient: () => ({ query: mockQuery, mutate: mockMutate }),
}))
jest.mock('@/contexts/keyringContext', () => ({
  KeyringContext: jest
    .requireActual<typeof React>('react')
    .createContext({ keyring: null, setKeyring: () => {} }),
}))

import {
  useAgentEnvironmentKeys,
  useNewAgentKeys,
  useShareMissingAgentKeys,
  useUpdateAgentHandlers,
} from '@/hooks/useAgentKeys'
import { KeyringContext } from '@/contexts/keyringContext'
import {
  OrganisationKeyring,
  decryptAsymmetric,
  envKeyring,
  getUserKxPrivateKey,
  getUserKxPublicKey,
  newEnvSalt,
  newEnvSeed,
  wrapEnvSecretsForAccount,
} from '@/utils/crypto'
import {
  AgentKeyring,
  newAgentKeyring,
  unwrapAgentKeyring,
  wrapAgentKeyring,
} from '@/utils/crypto/agents'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

type Environment = { id: string; seed: string; salt: string; publicKey: string }

const newMember = (): OrganisationKeyring => {
  const signing = _sodium.crypto_sign_keypair()
  return {
    publicKey: _sodium.to_hex(signing.publicKey),
    privateKey: _sodium.to_hex(signing.privateKey),
    symmetricKey: '00'.repeat(32),
  }
}

const newEnvironment = async (id: string): Promise<Environment> => {
  const seed = await newEnvSeed()
  return { id, seed, salt: await newEnvSalt(), publicKey: (await envKeyring(seed)).publicKey }
}

// As the CLI opens it, with the key an Agent token carries
const openAsAgent = async (sealed: string, agent: AgentKeyring) =>
  decryptAsymmetric(
    sealed,
    await getUserKxPrivateKey(agent.privateKey),
    await getUserKxPublicKey(agent.publicKey)
  )

describe('Agent keys made in the browser', () => {
  let container: HTMLDivElement
  let root: Root
  let me: OrganisationKeyring
  let admin: OrganisationKeyring
  let agent: AgentKeyring
  let other: AgentKeyring
  let environments: Environment[]
  let newAgentKeys: ReturnType<typeof useNewAgentKeys>
  let environmentKeys: ReturnType<typeof useAgentEnvironmentKeys>

  const Probe = () => {
    newAgentKeys = useNewAgentKeys()
    environmentKeys = useAgentEnvironmentKeys()
    return <span data-wrapping={String(environmentKeys.wrapping)} />
  }

  const mount = async (keyring: OrganisationKeyring | null = me) => {
    await act(async () => {
      root.render(
        <KeyringContext.Provider value={{ keyring, setKeyring: () => {} }}>
          <Probe />
        </KeyringContext.Provider>
      )
    })
  }

  // The hooks set state as they work
  const run = async <T,>(work: () => Promise<T>): Promise<T> => {
    let result!: T
    await act(async () => {
      result = await work()
    })
    return result
  }

  beforeAll(async () => {
    await _sodium.ready
    me = newMember()
    admin = newMember()
    agent = await newAgentKeyring()
    other = await newAgentKeyring()
    environments = [await newEnvironment('env-1'), await newEnvironment('env-2')]
  })

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    mockQuery.mockReset()
    mockMutate.mockReset()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  describe('for a new Agent', () => {
    const globalAccess = (...extra: unknown[]) => ({
      data: {
        organisationGlobalAccessUsers: [
          { id: 'member-me', identityKey: me.publicKey, self: true },
          { id: 'member-admin', identityKey: admin.publicKey, self: false },
          ...extra,
        ],
      },
    })

    test('the member and each member with global access get a copy of one new key', async () => {
      mockQuery.mockResolvedValue(globalAccess())
      await mount()

      const { identityKey, handlers } = await run(() => newAgentKeys('org-1'))

      expect(mockQuery).toHaveBeenCalledWith({
        query: 'GetGlobalAccessUsers',
        variables: { organisationId: 'org-1' },
        fetchPolicy: 'network-only',
      })
      expect(identityKey).toMatch(/^[0-9a-f]{64}$/)
      expect(handlers.map((handler) => Object.keys(handler).sort())).toEqual([
        ['memberId', 'wrappedKeyring'],
        ['memberId', 'wrappedKeyring'],
      ])
      expect(handlers.map((handler) => handler.memberId)).toEqual(['member-me', 'member-admin'])
      const mine = await unwrapAgentKeyring(handlers[0].wrappedKeyring, me, identityKey)
      expect(mine.publicKey).toBe(identityKey)
      expect(await unwrapAgentKeyring(handlers[1].wrappedKeyring, admin, identityKey)).toEqual(mine)
      // Each copy opens only for its own member
      await expect(
        unwrapAgentKeyring(handlers[1].wrappedKeyring, me, identityKey)
      ).rejects.toBeDefined()
    })

    test('a member who has not set up their account keys gets no copy', async () => {
      mockQuery.mockResolvedValue(
        globalAccess({ id: 'member-pending', identityKey: null, self: false }, null)
      )
      await mount()

      const { handlers } = await run(() => newAgentKeys('org-1'))

      expect(handlers.map((handler) => handler.memberId)).toEqual(['member-me', 'member-admin'])
    })

    test("the member's own copy is sealed to the keyring they unlocked", async () => {
      mockQuery.mockResolvedValue({
        data: {
          organisationGlobalAccessUsers: [
            { id: 'member-me', identityKey: admin.publicKey, self: true },
          ],
        },
      })
      await mount()

      const { identityKey, handlers } = await run(() => newAgentKeys('org-1'))

      expect(
        (await unwrapAgentKeyring(handlers[0].wrappedKeyring, me, identityKey)).publicKey
      ).toBe(identityKey)
    })

    test('each Agent gets a key of its own', async () => {
      mockQuery.mockResolvedValue(globalAccess())
      await mount()

      const first = await run(() => newAgentKeys('org-1'))
      const second = await run(() => newAgentKeys('org-1'))

      expect(second.identityKey).not.toBe(first.identityKey)
    })

    test('nothing is made while the keyring is locked', async () => {
      await mount(null)

      await expect(run(() => newAgentKeys('org-1'))).rejects.toThrow(
        'Unlock your keyring to continue.'
      )
      expect(mockQuery).not.toHaveBeenCalled()
    })
  })

  describe("for an app's environments", () => {
    const meshAgents: Record<string, AgentKeyring> = {}

    const workflow = (id: string, agentId: string, connectionIds: string[]) => ({
      id,
      agent: { __typename: 'AgentType', id: agentId, identityKey: meshAgents[agentId].publicKey },
      grants: connectionIds.map((connectionId) => ({ connection: { id: connectionId } })),
    })

    // The member's own key for an environment, as the Console returns it
    const ownKey = async ({ id, seed, salt, publicKey }: Environment) => ({
      id: `key-${id}`,
      identityKey: publicKey,
      ...(await wrapEnvSecretsForAccount({ seed, salt }, { identityKey: me.publicKey } as never)),
    })

    beforeAll(async () => {
      for (const id of ['agent-a', 'agent-b', 'agent-c']) meshAgents[id] = await newAgentKeyring()
    })

    beforeEach(() => {
      mockQuery.mockImplementation(async ({ query, variables }) => {
        if (query === 'GetAgentMesh')
          return {
            data: {
              agentWorkflows: [
                workflow('wf-1', 'agent-a', ['conn-1']),
                workflow('wf-2', 'agent-a', ['conn-1', 'conn-2']),
                workflow('wf-3', 'agent-b', ['conn-2']),
                workflow('wf-4', 'agent-c', ['conn-1']),
                null,
              ],
            },
          }
        const environment = environments.find((item) => item.id === variables.envId)
        return { data: { environmentKeys: environment ? [await ownKey(environment)] : [] } }
      })
    })

    test("each environment's seed and salt are sealed to the Agent, beside the environment's key", async () => {
      await mount()

      const keys = await run(() =>
        environmentKeys.wrapEnvironmentKeys(
          'app-1',
          ['env-1', 'env-2'],
          [{ identityKey: agent.publicKey }]
        )
      )

      expect(mockQuery).toHaveBeenCalledWith({
        query: 'GetEnvironmentKey',
        variables: { envId: 'env-1', appId: 'app-1' },
        fetchPolicy: 'network-only',
      })
      expect(keys.map((key) => key.environmentId)).toEqual(['env-1', 'env-2'])
      for (const [index, key] of Array.from(keys.entries())) {
        expect(Object.keys(key).sort()).toEqual([
          'environmentId',
          'identityKey',
          'wrappedSalt',
          'wrappedSeed',
        ])
        expect(key.identityKey).toBe(environments[index].publicKey)
        expect(await openAsAgent(key.wrappedSeed, agent)).toBe(environments[index].seed)
        expect(await openAsAgent(key.wrappedSalt, agent)).toBe(environments[index].salt)
        await expect(openAsAgent(key.wrappedSeed, other)).rejects.toBeDefined()
      }
    })

    test('keys for several Agents name the Agent each is for', async () => {
      await mount()

      const keys = await run(() =>
        environmentKeys.wrapEnvironmentKeys(
          'app-1',
          ['env-1'],
          [
            { id: 'agent-1', identityKey: agent.publicKey },
            { id: 'agent-2', identityKey: other.publicKey },
          ]
        )
      )

      expect(keys.map((key) => key.agentId)).toEqual(['agent-1', 'agent-2'])
      expect(await openAsAgent(keys[0].wrappedSeed, agent)).toBe(environments[0].seed)
      expect(await openAsAgent(keys[1].wrappedSeed, other)).toBe(environments[0].seed)
      await expect(openAsAgent(keys[1].wrappedSeed, agent)).rejects.toBeDefined()
      // The member's own key is read once for the environment, not once for each Agent
      expect(mockQuery).toHaveBeenCalledTimes(1)
    })

    test('an environment the member holds no key for stops it', async () => {
      await mount()

      await expect(
        run(() =>
          environmentKeys.wrapEnvironmentKeys(
            'app-1',
            ['env-1', 'env-unknown'],
            [{ identityKey: agent.publicKey }]
          )
        )
      ).rejects.toThrow('You can give an Agent only the environments you can access.')
    })

    test('nothing is read or wrapped while the keyring is locked', async () => {
      await mount(null)

      await expect(
        run(() =>
          environmentKeys.wrapEnvironmentKeys(
            'app-1',
            ['env-1'],
            [{ identityKey: agent.publicKey }]
          )
        )
      ).rejects.toThrow('Unlock your keyring to continue.')
      expect(mockQuery).not.toHaveBeenCalled()
    })

    test('says it is wrapping until it is done', async () => {
      let answer!: () => void
      mockQuery.mockReturnValue(
        new Promise((resolve) => (answer = () => resolve({ data: { environmentKeys: [] } })))
      )
      await mount()
      const wrapping = () => container.querySelector('span')!.getAttribute('data-wrapping')
      expect(wrapping()).toBe('false')

      let done!: Promise<unknown>
      await act(async () => {
        done = environmentKeys
          .wrapEnvironmentKeys('app-1', ['env-1'], [{ identityKey: agent.publicKey }])
          .catch(() => undefined)
      })
      expect(wrapping()).toBe('true')

      await act(async () => {
        answer()
        await done
      })
      expect(wrapping()).toBe('false')
    })

    test('a Connection gets keys for each Agent whose Workflows hold it, once each', async () => {
      await mount()

      const keys = await run(() =>
        environmentKeys.wrapConnectionEnvironmentKeys('org-1', 'conn-1', 'app-1', ['env-2'])
      )

      expect(mockQuery).toHaveBeenCalledWith({
        query: 'GetAgentMesh',
        variables: { organisationId: 'org-1' },
        fetchPolicy: 'network-only',
      })
      expect(keys.map((key) => [key.agentId, key.environmentId])).toEqual([
        ['agent-a', 'env-2'],
        ['agent-c', 'env-2'],
      ])
      expect(Object.keys(keys[0]).sort()).toEqual([
        'agentId',
        'environmentId',
        'identityKey',
        'wrappedSalt',
        'wrappedSeed',
      ])
      expect(keys[0].identityKey).toBe(environments[1].publicKey)
      expect(await openAsAgent(keys[0].wrappedSeed, meshAgents['agent-a'])).toBe(
        environments[1].seed
      )
      expect(await openAsAgent(keys[1].wrappedSalt, meshAgents['agent-c'])).toBe(
        environments[1].salt
      )
    })

    test('a Connection no Workflow holds needs no keys, and none are read', async () => {
      await mount()

      const keys = await run(() =>
        environmentKeys.wrapConnectionEnvironmentKeys('org-1', 'conn-unheld', 'app-1', ['env-1'])
      )

      expect(keys).toEqual([])
      expect(mockQuery).toHaveBeenCalledTimes(1)
      expect(mockQuery.mock.calls[0][0].query).toBe('GetAgentMesh')
    })
  })
})

describe('sharing the Agent keys a member holds', () => {
  let container: HTMLDivElement
  let root: Root
  let me: OrganisationKeyring
  let admin: OrganisationKeyring
  let developer: OrganisationKeyring
  let deployAgent: AgentKeyring
  let reviewAgent: AgentKeyring
  let updateAgentHandlers: ReturnType<typeof useUpdateAgentHandlers>

  const Probe = ({
    organisation,
  }: {
    organisation?: Parameters<typeof useShareMissingAgentKeys>[0]
  }) => {
    updateAgentHandlers = useUpdateAgentHandlers()
    useShareMissingAgentKeys(organisation)
    return null
  }

  const render = async (
    organisation?: Parameters<typeof useShareMissingAgentKeys>[0],
    keyring: OrganisationKeyring | null = me
  ) => {
    await act(async () => {
      root.render(
        <KeyringContext.Provider value={{ keyring, setKeyring: () => {} }}>
          <Probe organisation={organisation} />
        </KeyringContext.Provider>
      )
    })
    // The check on load runs after the render
    await act(async () => {
      for (let turn = 0; turn < 20; turn += 1)
        await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  const recipient = (id: string, keyring: OrganisationKeyring) => ({
    id,
    identityKey: keyring.publicKey,
  })

  type ListedAgent = {
    id: string
    identityKey: string
    wrappedKeyring: string | null
    missingKeyCopies: number
    keyRecipients: { id: string; identityKey: string }[]
  }

  // As the Console lists the Agents to a member who holds copies and may share them
  const listed = async ({ missing = 0 } = {}): Promise<{
    data: { agents: (ListedAgent | null)[] }
  }> => ({
    data: {
      agents: [
        {
          id: 'agent-deploy',
          identityKey: deployAgent.publicKey,
          wrappedKeyring: await wrapAgentKeyring(deployAgent, me.publicKey),
          missingKeyCopies: missing,
          keyRecipients: [
            recipient('member-me', me),
            recipient('member-admin', admin),
            recipient('member-dev', developer),
          ],
        },
        // The member holds no copy of this one
        {
          id: 'agent-server',
          identityKey: reviewAgent.publicKey,
          wrappedKeyring: null,
          missingKeyCopies: 0,
          keyRecipients: [],
        },
        {
          id: 'agent-review',
          identityKey: reviewAgent.publicKey,
          wrappedKeyring: await wrapAgentKeyring(reviewAgent, me.publicKey),
          missingKeyCopies: 0,
          keyRecipients: [recipient('member-me', me), recipient('member-admin', admin)],
        },
        null,
      ],
    },
  })

  const sentHandlers = () => mockMutate.mock.calls[0][0].variables.handlers

  beforeAll(async () => {
    await _sodium.ready
    me = newMember()
    admin = newMember()
    developer = newMember()
    deployAgent = await newAgentKeyring()
    reviewAgent = await newAgentKeyring()
  })

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    mockQuery.mockReset()
    mockMutate.mockReset()
    mockMutate.mockResolvedValue({ data: { updateAgentHandlers: { ok: true } } })
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.restoreAllMocks()
  })

  describe('on request', () => {
    test('every member listed gets a copy of each key the member holds, in one call with the whole set', async () => {
      mockQuery.mockResolvedValue(await listed())
      await render()

      const result = await updateAgentHandlers('org-1')

      expect(result).toEqual({ skipped: [] })
      expect(mockQuery).toHaveBeenCalledWith({
        query: 'GetAgentKeyRecipients',
        variables: { organisationId: 'org-1' },
        fetchPolicy: 'network-only',
      })
      expect(mockMutate).toHaveBeenCalledTimes(1)
      expect(mockMutate.mock.calls[0][0].mutation).toBe('UpdateAgentHandlersOp')
      expect(mockMutate.mock.calls[0][0].variables.organisationId).toBe('org-1')
      expect(sentHandlers().map((handler: any) => [handler.agentId, handler.memberId])).toEqual([
        ['agent-deploy', 'member-me'],
        ['agent-deploy', 'member-admin'],
        ['agent-deploy', 'member-dev'],
        ['agent-review', 'member-me'],
        ['agent-review', 'member-admin'],
      ])
      const [mine, admins, developers, , reviewForAdmin] = sentHandlers()
      expect(await unwrapAgentKeyring(mine.wrappedKeyring, me, deployAgent.publicKey)).toEqual(
        deployAgent
      )
      expect(await unwrapAgentKeyring(admins.wrappedKeyring, admin, deployAgent.publicKey)).toEqual(
        deployAgent
      )
      expect(
        await unwrapAgentKeyring(developers.wrappedKeyring, developer, deployAgent.publicKey)
      ).toEqual(deployAgent)
      expect(
        await unwrapAgentKeyring(reviewForAdmin.wrappedKeyring, admin, reviewAgent.publicKey)
      ).toEqual(reviewAgent)
      // Each copy opens only for its own member
      await expect(
        unwrapAgentKeyring(admins.wrappedKeyring, developer, deployAgent.publicKey)
      ).rejects.toBeDefined()
    })

    test('an Agent whose copy cannot be opened is skipped and reported, and the others are shared', async () => {
      const { data } = await listed()
      // Sealed to someone else
      data.agents[0]!.wrappedKeyring = await wrapAgentKeyring(deployAgent, admin.publicKey)
      mockQuery.mockResolvedValue({ data })
      await render()

      const result = await updateAgentHandlers('org-1')

      expect(result).toEqual({ skipped: ['agent-deploy'] })
      expect(sentHandlers().map((handler: any) => handler.agentId)).toEqual([
        'agent-review',
        'agent-review',
      ])
    })

    test('an Agent with a member whose key cannot take a copy is skipped whole', async () => {
      const { data } = await listed()
      data.agents[0]!.keyRecipients[2].identityKey = 'not a key'
      mockQuery.mockResolvedValue({ data })
      await render()

      const result = await updateAgentHandlers('org-1')

      expect(result).toEqual({ skipped: ['agent-deploy'] })
      expect(sentHandlers().every((handler: any) => handler.agentId === 'agent-review')).toBe(true)
    })

    test('nothing is sent when the member holds no key the server asks them to share', async () => {
      mockQuery.mockResolvedValue({
        data: {
          agents: [
            {
              id: 'agent-deploy',
              identityKey: deployAgent.publicKey,
              wrappedKeyring: await wrapAgentKeyring(deployAgent, me.publicKey),
              missingKeyCopies: 0,
              // A member who may not share it is told no one
              keyRecipients: [],
            },
          ],
        },
      })
      await render()

      expect(await updateAgentHandlers('org-1')).toEqual({ skipped: [] })
      expect(mockMutate).not.toHaveBeenCalled()
    })

    test('a refusal by the server is passed on', async () => {
      mockQuery.mockResolvedValue(await listed())
      mockMutate.mockRejectedValue(new Error('Every member with access to the Agent needs a copy'))
      await render()

      await expect(updateAgentHandlers('org-1')).rejects.toThrow('Every member with access')
    })

    test('a quiet run asks the Console to show no error of its own', async () => {
      mockQuery.mockResolvedValue(await listed())
      await render()

      await updateAgentHandlers('org-1', { quiet: true })

      expect(mockQuery.mock.calls[0][0].context).toEqual({ suppressGlobalErrorToast: true })
      expect(mockMutate.mock.calls[0][0].context).toEqual({ suppressGlobalErrorToast: true })
    })

    test('nothing is read while the keyring is locked', async () => {
      await render(undefined, null)

      await expect(updateAgentHandlers('org-1')).rejects.toThrow('Unlock your keyring to continue.')
      expect(mockQuery).not.toHaveBeenCalled()
    })
  })

  describe('on loading the Agents pages', () => {
    const permissions = (agentPermissions: Record<string, string[]>, agents = ['update']) =>
      JSON.stringify({
        permissions: { Agents: ['read', ...agents] },
        app_permissions: {},
        agent_permissions: agentPermissions,
        global_access: false,
      })
    const sharer = {
      id: 'org-1',
      role: { permissions: permissions({ AgentMemberships: ['create'] }) },
    }

    test('copies are shared once when the server says some are missing', async () => {
      mockQuery.mockResolvedValue(await listed({ missing: 1 }))

      await render(sharer)
      // A later render of the same page does not run it again
      await render({ ...sharer })

      expect(mockMutate).toHaveBeenCalledTimes(1)
      expect(sentHandlers()).toHaveLength(5)
      expect(mockQuery.mock.calls.map(([options]) => options.context)).toEqual([
        { suppressGlobalErrorToast: true },
        { suppressGlobalErrorToast: true },
      ])
      expect(console.error).not.toHaveBeenCalled()
    })

    test('another organisation shown on the same page is checked once too', async () => {
      mockQuery.mockResolvedValue(await listed())

      await render(sharer)
      await render({ ...sharer, id: 'org-2' })
      await render({ ...sharer, id: 'org-2' })

      expect(mockQuery.mock.calls.map(([options]) => options.variables)).toEqual([
        { organisationId: 'org-1' },
        { organisationId: 'org-2' },
      ])
    })

    test('nothing is sent when no copy is missing', async () => {
      mockQuery.mockResolvedValue(await listed())

      await render(sharer)

      expect(mockQuery).toHaveBeenCalledTimes(1)
      expect(mockMutate).not.toHaveBeenCalled()
    })

    test('a copy missing only from an Agent whose key the member does not hold is left alone', async () => {
      const { data } = await listed()
      data.agents[1]!.missingKeyCopies = 2
      mockQuery.mockResolvedValue({ data })

      await render(sharer)

      expect(mockMutate).not.toHaveBeenCalled()
    })

    test.each([
      ['cannot add members to an Agent', permissions({}), sharer.id],
      ['cannot update Agents', permissions({ AgentMemberships: ['create'] }, []), sharer.id],
    ])('a member who %s does not check', async (_, rolePermissions, id) => {
      await render({ id, role: { permissions: rolePermissions } })

      expect(mockQuery).not.toHaveBeenCalled()
    })

    test('it waits for the keyring to be unlocked', async () => {
      mockQuery.mockResolvedValue(await listed({ missing: 1 }))

      await render(sharer, null)
      expect(mockQuery).not.toHaveBeenCalled()

      await render(sharer)
      expect(mockMutate).toHaveBeenCalledTimes(1)
    })

    test('a failure is logged and never thrown', async () => {
      mockQuery.mockResolvedValue(await listed({ missing: 1 }))
      mockMutate.mockRejectedValue(new Error('No'))

      await render(sharer)

      expect(console.error).toHaveBeenCalledWith(
        'The Agent keys could not be shared',
        expect.any(Error)
      )
    })

    test('a copy that cannot be opened is logged', async () => {
      const { data } = await listed({ missing: 1 })
      data.agents[0]!.wrappedKeyring = await wrapAgentKeyring(deployAgent, admin.publicKey)
      mockQuery.mockResolvedValue({ data })

      await render(sharer)

      expect(console.error).toHaveBeenCalledWith(
        'Your copy of the key of these Agents cannot be used: agent-deploy'
      )
    })
  })
})
