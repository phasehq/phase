import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useMutation, useQuery } from '@apollo/client'
import {
  AgentActionApproveDialog,
  AgentActionReview,
  type AgentActionRequest,
} from '@/components/agents/AgentActionRequest'
import GetAgentSettings from '@/graphql/queries/agents/getAgentSettings.gql'
import { buttonNamed, click, field, settle, type } from './customConnectionTestKit'
import { translatePage } from '@/tests/helpers/pageTranslation'

jest.mock('@/graphql/mutations/agents/manageAgentAssets.gql', () => ({
  ApproveAgentRequestActionOp: 'approve',
}))
jest.mock('@/graphql/queries/agents/getAgentSettings.gql', () => ({
  __esModule: true,
  default: Symbol('GetAgentSettings'),
}))
jest.mock('@/graphql/queries/syncing/getServerKey.gql', () => ({
  __esModule: true,
  default: Symbol('GetServerKey'),
}))
// The member's own environment keys, wrapped for the Agent. Tested with the hook itself.
const mockWrapEnvironmentKeys = jest.fn()
jest.mock('@/hooks/useAgentKeys', () => ({
  useAgentEnvironmentKeys: () => ({
    wrapEnvironmentKeys: mockWrapEnvironmentKeys,
    wrapping: false,
  }),
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useMutation: jest.fn(),
  useQuery: jest.fn(),
}))
jest.mock('@/components/common/GenericDialog', () =>
  jest.requireActual('./customConnectionTestKit').dialogMock()
)
jest.mock('@/components/agents/AgentSelect', () =>
  jest.requireActual('./customConnectionTestKit').selectMock()
)
jest.mock('@/components/agents/AgentDialogs', () => ({ ConfirmAgentAction: () => null }))
jest.mock('@/components/agents/HardenedRequestMarkdown', () => ({
  HardenedRequestMarkdown: ({ text }: { text: string }) => <div>{text}</div>,
}))
jest.mock('react-toastify', () => ({ toast: { error: jest.fn(), success: jest.fn() } }))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const base = {
  id: 'request-1',
  status: 'pending',
  revision: 'request-v1',
  workflow: { name: 'Default' },
  agent: { name: 'Deploy Agent', identityKey: 'agent-identity-key' },
  connection: { id: 'connection-1', name: 'GitHub' },
}

const blockedCall = {
  method: 'DELETE',
  host: 'api.github.com',
  path: '/repos/acme/x',
  class: 'delete',
}

const allowRequest = (): AgentActionRequest => ({
  ...base,
  title: 'Allow DELETE /repos/acme/x on GitHub',
  durationSeconds: 3600,
  action: {
    type: 'agent_grant.allow',
    version: 1,
    connectionId: 'connection-1',
    allow: { match: { methods: ['DELETE'], path: '/repos/acme/x' } },
    blockedCall,
  },
  actionReview: {
    type: 'agent_grant.allow',
    title: 'Allow DELETE /repos/acme/x on GitHub',
    requiresSecret: false,
    current: {
      name: 'GitHub',
      policy: { version: 1, default: 'allow', rules: [{ class: 'delete', effect: 'ask' }] },
      temporaryAllows: [],
    },
    requested: {
      allow: { match: { methods: ['DELETE'], path: '/repos/acme/x' } },
      blockedCall,
      durationSeconds: 3600,
    },
  },
})

const renewRequest = (): AgentActionRequest => ({
  ...base,
  title: 'Renew access to GitHub',
  durationSeconds: 86400,
  action: { type: 'agent_grant.renew', version: 1, connectionId: 'connection-1' },
  actionReview: {
    type: 'agent_grant.renew',
    title: 'Renew access to GitHub',
    requiresSecret: false,
    current: { name: 'GitHub', state: 'expired', expiresAt: '2026-11-13T10:00:00Z' },
    requested: { durationSeconds: 86400 },
  },
})

const contextRequest = (
  requested = '# Notes\nUse the staging repo.\n<script>alert(1)</script>'
): AgentActionRequest => ({
  ...base,
  connection: null,
  title: 'Update the context of Default',
  action: { type: 'agent_workflow.context_update', version: 1, markdown: requested },
  actionReview: {
    type: 'agent_workflow.context_update',
    title: 'Update the context of Default',
    requiresSecret: false,
    current: { markdown: '# Notes\nUse the production repo.' },
    requested: { markdown: requested },
  },
})

describe('reviewing requests for access, renewals and context', () => {
  let container: HTMLDivElement
  let root: Root
  let approve: jest.Mock
  let fallback: number | undefined

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    fallback = 28800
    approve = jest
      .fn()
      .mockResolvedValue({ data: { approveAgentRequestAction: { runtimeAction: 'retry' } } })
    ;(useMutation as jest.Mock).mockReturnValue([approve, { loading: false }])
    ;(useQuery as jest.Mock).mockImplementation((document) =>
      document === GetAgentSettings
        ? {
            data: { agentSettings: { defaultRequestDurationSeconds: fallback } },
          }
        : { data: { serverPublicKey: 'key' } }
    )
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const open = async (request: AgentActionRequest) => {
    await act(async () =>
      root.render(<AgentActionApproveDialog request={request} organisationId="org-1" />)
    )
    await click(container, 'Review and approve')
  }
  const select = (suffix: string) =>
    container.querySelector<HTMLSelectElement>(`select[id$="${suffix}"]`)!
  const choose = async (element: HTMLSelectElement, value: string) =>
    act(async () => {
      element.value = value
      element.dispatchEvent(new Event('change', { bubbles: true }))
    })
  const options = (element: HTMLSelectElement) =>
    Array.from(element.options).map((option) => option.value)
  const approved = async (label: string) => {
    await click(container, label)
    await settle(() => approve.mock.calls.length > 0)
    return approve.mock.calls[0][0].variables
  }

  describe('an allow', () => {
    test('shows the call that was refused, the rule that would be added, and that it is temporary', async () => {
      await open(allowRequest())

      const text = container.textContent!
      expect(text).toContain('The refused call, as the Agent reports it')
      expect(text).toContain('DELETE api.github.com')
      expect(text).toContain('/repos/acme/x')
      expect(text).toContain('Rule that would be added')
      expect(text).toContain('Allow DELETE /repos/acme/x')
      expect(text).toContain('This is temporary')
      expect(text).toContain('asked for 1 hour')
      expect(text).toContain(
        "The Connection's rules now: reads, creates and updates allowed, deletes ask."
      )
    })

    test('a rule by path alone reads as every method, whatever one call was refused', async () => {
      const request = allowRequest()
      const allow = { match: { path: '/repos/acme/x' } }
      const action = request.action as Record<string, unknown>
      const review = request.actionReview as Record<string, unknown>
      await open({
        ...request,
        action: { ...action, allow },
        actionReview: {
          ...review,
          requested: { ...(review.requested as Record<string, unknown>), allow },
        },
      })

      const text = container.textContent!
      expect(text).toContain('DELETE api.github.com')
      expect(text).toContain('Allow any method /repos/acme/x')
    })

    test('starts at the requested duration and never offers until revoked', async () => {
      await open(allowRequest())

      const duration = select('-duration')
      expect(duration.value).toBe('1h')
      expect(options(duration)).not.toContain('forever')
      expect(options(duration)).toEqual(['1h', '8h', '24h', '7d', 'custom'])
    })

    test('approves for the requested duration, as filed', async () => {
      await open(allowRequest())
      const variables = await approved('Approve and allow')

      expect(variables).toMatchObject({
        requestId: 'request-1',
        expectedRevision: 'request-v1',
        durationSeconds: 3600,
      })
      expect(variables).not.toHaveProperty('untilRevoked')
      expect(variables).not.toHaveProperty('action')
    })

    test('a different duration is sent as chosen', async () => {
      await open(allowRequest())
      await choose(select('-duration'), '7d')

      expect(container.textContent).not.toContain('Your organisation')
      expect((await approved('Approve and allow')).durationSeconds).toBe(7 * 86400)
    })

    test('a custom duration is held to 30 days', async () => {
      await open(allowRequest())
      await choose(select('-duration'), 'custom')
      expect(container.textContent).toContain('A custom duration can be up to 30 days.')
      await choose(select('-duration-unit'), 'days')
      await type(field(container, 'Custom duration'), '31')

      // An allow always ends, so until revoked is not suggested.
      expect(container.querySelector('[role="alert"]')!.textContent).toBe(
        'Access lasts at most 30 days.'
      )
      expect(buttonNamed(container, 'Approve and allow')!.disabled).toBe(true)

      await type(field(container, 'Custom duration'), '30')
      expect((await approved('Approve and allow')).durationSeconds).toBe(30 * 86400)
    })

    test('an allow with no duration starts at the organisation default and sends it', async () => {
      fallback = 3600
      const request = allowRequest()
      await open({
        ...request,
        durationSeconds: null,
        actionReview: {
          ...(request.actionReview as object),
          requested: { ...(request.actionReview as any).requested, durationSeconds: undefined },
        } as any,
      })
      expect(select('-duration').value).toBe('1h')
      expect((await approved('Approve and allow')).durationSeconds).toBe(3600)
    })

    test('the reviewer can narrow the rule before approving', async () => {
      await open(allowRequest())
      await click(container, 'Narrow the rule')
      await type(field(container, 'Path'), '/repos/acme/x/*')

      expect(container.textContent).toContain('Allow DELETE /repos/acme/x/*')
      const variables = await approved('Approve and allow')
      expect(variables.action).toEqual({
        type: 'agent_grant.allow',
        version: 1,
        connectionId: 'connection-1',
        allow: { match: { methods: ['DELETE'], path: '/repos/acme/x/*' } },
        blockedCall,
      })
    })

    test('a class request can be narrowed to the refused call, and never to credential minting', async () => {
      const request = allowRequest()
      ;(request.action as any).allow = { class: 'delete' }
      ;(request.actionReview as any).requested.allow = { class: 'delete' }
      await open(request)
      await click(container, 'Narrow the rule')

      const kinds = Array.from(container.querySelectorAll<HTMLSelectElement>('select')).flatMap(
        (element) => options(element)
      )
      expect(kinds).not.toContain('credential_minting')
      // Each kind of call says which methods it covers.
      expect(
        Array.from(select('-allow-class').options).map((option) => option.textContent)
      ).toEqual([
        'Read · GET, HEAD, OPTIONS',
        'Create · POST',
        'Update · PUT, PATCH and other methods',
        'Delete · DELETE',
      ])
      await choose(select('-allow-scope'), 'match')
      await type(field(container, 'Path'), '/repos/acme/x')
      const variables = await approved('Approve and allow')
      expect(variables.action.allow).toEqual({
        match: { methods: ['DELETE'], path: '/repos/acme/x' },
      })
      expect(JSON.stringify(variables)).not.toContain('credential_minting')
    })

    test('a narrowed path with a percent escape or a control character cannot be approved', async () => {
      await open(allowRequest())
      await click(container, 'Narrow the rule')
      expect(field(container, 'Path').placeholder).toBe('/v1/items/*')
      await type(field(container, 'Path'), '/repos/acme/a%20b')
      expect(buttonNamed(container, 'Approve and allow')!.disabled).toBe(true)
      expect(buttonNamed(container, 'Approve and allow')!.title).toBe(
        'Write the path decoded, for example a space instead of %20; paths are compared after decoding.'
      )
      await type(field(container, 'Path'), '/repos/acme/a\u0007b')
      expect(buttonNamed(container, 'Approve and allow')!.title).toBe(
        'The path has a control character.'
      )
    })

    test('the request list shows the same rule without a dialog', async () => {
      await act(async () => root.render(<AgentActionReview request={allowRequest()} />))
      expect(container.textContent).toContain('Allow DELETE /repos/acme/x')
      expect(container.textContent).toContain('This is temporary')
    })

    // Translation replaces the closing note's text nodes, which React then can't take out one by one
    test('the request list drops an allow that ran out on a page the browser has translated', async () => {
      const inForce = (temporaryAllows: unknown[]): AgentActionRequest => {
        const request = allowRequest()
        const review = request.actionReview as Record<string, any>
        return {
          ...request,
          actionReview: { ...review, current: { ...review.current, temporaryAllows } },
        }
      }
      const earlier = { id: 'allow-1', class: 'update', expiresAt: '2999-01-01T00:00:00Z' }
      const note =
        'This is temporary: asked for 1 hour. The allow ends on its own and never changes a ' +
        "Block rule or the secret guard. The Connection's rules now: reads, creates and updates " +
        'allowed, deletes ask.'
      await act(async () => root.render(<AgentActionReview request={inForce([earlier])} />))
      const closing = Array.from(container.querySelectorAll('p')).pop()!
      expect(closing.textContent).toBe(`${note} 1 temporary allow is in force.`)

      translatePage(document.body)
      await act(async () => root.render(<AgentActionReview request={inForce([])} />))

      expect(closing.textContent).toBe(note)
    })

    // Translation replaces the app layout's words, which React then can't remove for the other's
    test('an allow whose app was deleted is still shown on a page the browser has translated', async () => {
      const onApp = (app: { id: string; name: string } | null): AgentActionRequest => {
        const request = allowRequest()
        const review = request.actionReview as Record<string, any>
        return {
          ...request,
          actionReview: {
            ...review,
            current: {
              ...review.current,
              app,
              environments: app ? [{ id: 'env-1', name: 'Development' }] : [],
            },
            requested: { ...review.requested, allow: { classes: ['update'] } },
          },
        }
      }
      await act(async () =>
        root.render(<AgentActionReview request={onApp({ id: 'app-1', name: 'orders' })} />)
      )
      expect(container.textContent).toContain(
        'Asks for Update secrets on GitHub, which its access rules answer with Ask.'
      )

      translatePage(document.body)
      await act(async () => root.render(<AgentActionReview request={onApp(null)} />))

      expect(container.textContent).toContain(
        'Asks to let one kind of call through on GitHub, which the access rules refused with Ask.'
      )
    })

    describe('on an AWS Connection', () => {
      const everyService = 'it applies to every AWS service this Connection reaches'
      const awsRequest = (): AgentActionRequest => {
        const request = allowRequest()
        const refused = { method: 'POST', host: 'sts.amazonaws.com', path: '/', class: 'create' }
        const allow = { match: { methods: ['POST'], path: '/' } }
        const review = request.actionReview as Record<string, any>
        return {
          ...request,
          connection: { id: 'connection-1', name: 'AWS', serviceType: 'aws' },
          action: { ...(request.action as object), allow, blockedCall: refused },
          actionReview: {
            ...review,
            current: { ...review.current, name: 'AWS' },
            requested: { ...review.requested, allow, blockedCall: refused },
          },
        }
      }

      test('warns that the rule has no host and reaches every AWS service, as reviewed and while narrowing', async () => {
        await open(awsRequest())
        const review = container.querySelector('section[aria-label="Requested change"]')!
        expect(review.textContent).toContain('POST sts.amazonaws.com')
        expect(review.textContent).toContain('This rule names no host.')
        expect(review.textContent).toContain(everyService)

        // Said once, and still on screen for a narrower path or a whole class.
        const warnings = () => container.textContent!.split(everyService).length - 1
        await click(container, 'Narrow the rule')
        expect(warnings()).toBe(1)
        await choose(select('-allow-scope'), 'class')
        expect(warnings()).toBe(1)
      })

      test('warns whatever the letter case of the service type', async () => {
        const request = awsRequest()
        await open({ ...request, connection: { ...request.connection!, serviceType: 'AWS' } })
        expect(container.textContent).toContain(everyService)
      })

      test('the request list warns the same way', async () => {
        await act(async () => root.render(<AgentActionReview request={awsRequest()} />))
        expect(container.textContent).toContain(everyService)
      })

      test('another Connection gets no such warning', async () => {
        const request = allowRequest()
        await open({
          ...request,
          connection: { id: 'connection-1', name: 'GitHub', serviceType: 'github' },
        })
        expect(container.textContent).not.toContain('names no host')
        await click(container, 'Narrow the rule')
        expect(container.textContent).not.toContain(everyService)
      })
    })

    describe('on a custom Connection', () => {
      const everyHost = 'it applies on every host this Connection covers'
      const twoHosts = [
        { match: 'exact', value: 'admin.example.com', port: 443 },
        { match: 'exact', value: 'api.example.com', port: 8443 },
      ]
      const customRequest = (
        hosts: unknown[],
        blockedCallCovered: boolean | null = true
      ): AgentActionRequest => {
        const request = allowRequest()
        const review = request.actionReview as Record<string, any>
        return {
          ...request,
          connection: { id: 'connection-1', name: 'Example API', serviceType: 'http' },
          actionReview: {
            ...review,
            current: { ...review.current, name: 'Example API', hosts, blockedCallCovered },
          },
        }
      }

      test('warns that the rule applies on every host it lists, as reviewed and while narrowing', async () => {
        await open(customRequest(twoHosts))
        const review = container.querySelector('section[aria-label="Requested change"]')!
        expect(review.textContent).toContain('This rule names no host.')
        expect(review.textContent).toContain(everyHost)
        expect(review.textContent).toContain('admin.example.com:443')
        expect(review.textContent).toContain('api.example.com:8443')

        const warnings = () => container.textContent!.split(everyHost).length - 1
        expect(warnings()).toBe(1)
        await click(container, 'Narrow the rule')
        expect(warnings()).toBe(1)
        await choose(select('-allow-scope'), 'class')
        expect(warnings()).toBe(1)
      })

      test('lists a suffix rule with the name it covers itself', async () => {
        await open(customRequest([{ match: 'suffix', value: '.example.com', port: 443 }]))
        expect(container.textContent).toContain(everyHost)
        expect(container.textContent).toContain('*.example.com:443 and example.com:443')
      })

      test('the request list warns the same way', async () => {
        await act(async () => root.render(<AgentActionReview request={customRequest(twoHosts)} />))
        expect(container.textContent).toContain(everyHost)
        expect(container.textContent).toContain('api.example.com:8443')
      })

      test('a Connection on one exact host gets no such warning', async () => {
        await open(customRequest([{ match: 'exact', value: 'api.example.com', port: 443 }]))
        expect(container.textContent).not.toContain('names no host')
      })

      test('says when the Connection does not cover the host the Agent named', async () => {
        const notCovered = 'The Agent named a host this Connection does not cover.'
        await open(customRequest([{ match: 'exact', value: 'api.example.com', port: 443 }]))
        expect(container.textContent).not.toContain(notCovered)

        await act(async () => root.unmount())
        root = createRoot(container)
        await open(customRequest([{ match: 'exact', value: 'api.example.com', port: 443 }], false))
        expect(container.textContent).toContain(notCovered)
      })
    })
  })

  describe('a renewal', () => {
    const accessRow = () =>
      Array.from(container.querySelectorAll('dt')).find((term) => term.textContent === 'Access')

    test('shows the Connection, where its access stands and the duration asked for', async () => {
      await open(renewRequest())

      const text = container.textContent!
      expect(text).toContain('GitHub')
      expect(text).toContain('Expired')
      expect(text).toContain('1 day')
    })

    test('names no app for a Connection that is not about one', async () => {
      await open(renewRequest())

      expect(container.textContent).not.toContain('Environments')
    })

    const holding = (expiresAt: string | null) => {
      const request = renewRequest()
      request.actionReview = {
        ...request.actionReview!,
        current: { name: 'GitHub', state: 'active', expiresAt },
      }
      return request
    }
    const shorter = 'Approving for a shorter time does not shorten it'

    test('starts at until revoked when the Workflow already has that, and says so', async () => {
      // Asked for 1 day; the access it has never ends.
      await open(holding(null))

      expect(select('-duration').value).toBe('forever')
      expect(container.textContent).toContain(
        'This Workflow already has this access until revoked.'
      )
      expect(container.textContent).not.toContain(shorter)
      // Approved as it stands, nothing is cut short.
      const variables = await approved('Approve renewal')
      expect(variables.untilRevoked).toBe(true)
      expect(variables).not.toHaveProperty('durationSeconds')
    })

    test('starts at the end the Workflow already has when that is later than what was asked', async () => {
      // Asked for 1 day; the access it has ends in 3.
      await open(holding(new Date(Date.now() + 3 * 86400_000 + 60_000).toISOString()))

      const duration = select('-duration')
      expect(duration.value).toBe('keep')
      expect(duration.options[0].textContent).toBe('Keep current end (in 3 days)')
      expect(container.textContent).toMatch(
        /This Workflow already has this access, ending in 3 days/
      )
      // Keeping it sends no duration: the server then changes nothing.
      const variables = await approved('Approve renewal')
      expect(variables).not.toHaveProperty('durationSeconds')
      expect(variables).not.toHaveProperty('untilRevoked')
    })

    test('a longer end than the Workflow has is offered as usual, with no way to keep', async () => {
      // Asked for 1 day; the access it has ends in an hour.
      await open(holding(new Date(Date.now() + 3600_000).toISOString()))

      expect(select('-duration').value).toBe('24h')
      expect(options(select('-duration'))).not.toContain('keep')
    })

    test('says so when the reviewer picks less than the Workflow already has', async () => {
      await open(holding(null))
      await choose(select('-duration'), '1h')

      expect(container.textContent).toContain(shorter)
      await choose(select('-duration'), 'forever')
      expect(container.textContent).not.toContain(shorter)
    })

    test('says nothing of the kind when the access has ended', async () => {
      await open(renewRequest())

      expect(container.textContent).not.toContain('already has this access')
    })

    test('shows access a member revoked as revoked, with when it was revoked', async () => {
      const request = renewRequest()
      request.actionReview = {
        ...request.actionReview!,
        current: {
          name: 'GitHub',
          state: 'revoked',
          expiresAt: '2026-11-13T10:00:00Z',
          revokedAt: '2026-11-13T07:00:00Z',
        },
      }
      await open(request)

      expect(container.textContent).toContain('Revoked')
      expect(container.textContent).not.toContain('Expired')
      const times = Array.from(container.querySelectorAll('time')).map((time) => time.dateTime)
      expect(times).toContain('2026-11-13T07:00:00.000Z')
      expect(times).not.toContain('2026-11-13T10:00:00.000Z')
    })

    test('shows the app and the environments the renewed access reaches', async () => {
      const request = renewRequest()
      request.actionReview = {
        ...request.actionReview!,
        current: {
          name: 'Orders secrets',
          state: 'expired',
          expiresAt: '2026-11-13T10:00:00Z',
          app: { id: 'app-1', name: 'Orders' },
          appRestricted: false,
          environments: [
            { id: 'env-1', name: 'Development', envType: 'DEV' },
            { id: 'env-2', name: 'Production', envType: 'PROD' },
          ],
          hiddenEnvironmentCount: 0,
        },
      }
      await open(request)

      const text = container.textContent!
      expect(text).toContain('Orders')
      expect(text).toContain('Development')
      expect(text).toContain('Production')
    })

    test('shows the access the renewed grant gives back', async () => {
      const request = renewRequest()
      request.actionReview = {
        ...request.actionReview!,
        current: {
          name: 'Orders secrets',
          state: 'expired',
          expiresAt: '2026-11-13T10:00:00Z',
          policy: { version: 1, default: 'allow', rules: [] },
          app: { id: 'app-1', name: 'Orders' },
          appRestricted: false,
          environments: [{ id: 'env-1', name: 'Production', envType: 'PROD' }],
          hiddenEnvironmentCount: 0,
        },
      }
      await open(request)

      expect(accessRow()?.nextElementSibling?.textContent).toBe('Reads and writes allowed')
    })

    test('shows no access rules for a Connection that takes none', async () => {
      await open(renewRequest())

      expect(accessRow()).toBeUndefined()
    })

    test('says so when the viewer cannot see the app a renewal is about', async () => {
      const request = renewRequest()
      request.actionReview = {
        ...request.actionReview!,
        current: {
          name: 'App secrets',
          state: 'expired',
          expiresAt: '2026-11-13T10:00:00Z',
          app: null,
          appRestricted: true,
          environments: [],
          hiddenEnvironmentCount: 2,
        },
      }
      await open(request)

      const text = container.textContent!
      expect(text).toContain("An app you can't access")
      expect(text).toContain("2 environments you can't access")
    })

    test('offers until revoked, and sends it', async () => {
      await open(renewRequest())
      expect(select('-duration').value).toBe('24h')
      expect(options(select('-duration'))).toContain('forever')

      await choose(select('-duration'), 'forever')
      const variables = await approved('Approve renewal')
      expect(variables.untilRevoked).toBe(true)
      expect(variables).not.toHaveProperty('durationSeconds')
    })

    test('a renewal with no duration starts at the organisation default and sends it', async () => {
      fallback = 604800
      const request = renewRequest()
      await open({
        ...request,
        durationSeconds: null,
        actionReview: { ...(request.actionReview as object), requested: {} } as any,
      })
      expect(select('-duration').value).toBe('7d')
      expect(container.textContent).not.toContain('The Agent asked for')
      expect((await approved('Approve renewal')).durationSeconds).toBe(604800)
    })

    test('a custom duration is sent in seconds', async () => {
      await open(renewRequest())
      await choose(select('-duration'), 'custom')
      await type(field(container, 'Custom duration'), '3')
      await choose(select('-unit'), 'days')

      expect((await approved('Approve renewal')).durationSeconds).toBe(259200)
    })

    test('a duration below the minimum is refused', async () => {
      await open(renewRequest())
      await choose(select('-duration'), 'custom')
      await choose(select('-unit'), 'minutes')
      await type(field(container, 'Custom duration'), '2')

      expect(container.textContent).toContain('at least 5 minutes')
      expect(buttonNamed(container, 'Approve renewal')!.disabled).toBe(true)
    })

    describe("of an app's secrets", () => {
      const KEYS = [
        { environmentId: 'env-1', identityKey: 'key-1', wrappedSeed: 'seed', wrappedSalt: 'salt' },
      ]
      const SERVER_READS =
        "Server-side key management is on for this Agent, so Phase's servers can read this app's secrets through it."
      const appRenewal = (
        sseEnabled: boolean,
        serverSideKeyManagementEnabled = false
      ): AgentActionRequest => {
        const request = renewRequest()
        return {
          ...request,
          agent: {
            name: 'Deploy Agent',
            identityKey: 'agent-identity-key',
            serverSideKeyManagementEnabled,
          },
          connection: {
            id: 'connection-1',
            name: 'Orders secrets',
            serviceType: 'phase_app',
            app: { id: 'app-1', sseEnabled },
          },
          actionReview: {
            ...request.actionReview!,
            current: {
              name: 'Orders secrets',
              state: 'expired',
              expiresAt: '2026-11-13T10:00:00Z',
              app: { id: 'app-1', name: 'Orders' },
              appRestricted: false,
              environments: [
                { id: 'env-1', name: 'Development', envType: 'DEV' },
                { id: 'env-2', name: 'Production', envType: 'PROD' },
              ],
              hiddenEnvironmentCount: 0,
            },
          },
        }
      }

      beforeEach(() => mockWrapEnvironmentKeys.mockResolvedValue(KEYS))

      test("renewing an end-to-end encrypted app gives the Agent each environment's key again", async () => {
        await open(appRenewal(false))
        const variables = await approved('Approve renewal')

        expect(mockWrapEnvironmentKeys).toHaveBeenCalledWith(
          'app-1',
          ['env-1', 'env-2'],
          [{ identityKey: 'agent-identity-key' }]
        )
        expect(variables.inputs).toEqual({ environmentKeys: KEYS })
      })

      test('renewing an app with server-side encryption sends no keys', async () => {
        await open(appRenewal(true, true))
        const variables = await approved('Approve renewal')

        expect(mockWrapEnvironmentKeys).not.toHaveBeenCalled()
        expect(variables).not.toHaveProperty('inputs')
        expect(container.textContent).not.toContain(SERVER_READS)
      })

      test('nothing is renewed when the keys cannot be wrapped, and the reason is shown', async () => {
        mockWrapEnvironmentKeys.mockRejectedValue(new Error('Unlock your keyring to continue.'))
        await open(appRenewal(false))
        await click(container, 'Approve renewal')
        await settle(() => !!container.querySelector('[role="alert"]'))

        expect(approve).not.toHaveBeenCalled()
        expect(container.querySelector('[role="alert"]')!.textContent).toContain(
          'Unlock your keyring to continue.'
        )
      })

      test("says Phase's servers can read it through an Agent whose key the server holds", async () => {
        await open(appRenewal(false, true))
        expect(container.textContent).toContain(SERVER_READS)

        await open(appRenewal(false, false))
        expect(container.textContent).not.toContain(SERVER_READS)
      })
    })

    test('a renewal of a Connection that is no app sends no keys', async () => {
      await open(renewRequest())
      const variables = await approved('Approve renewal')

      expect(mockWrapEnvironmentKeys).not.toHaveBeenCalled()
      expect(variables).not.toHaveProperty('inputs')
    })
  })

  describe('a context change', () => {
    test('shows a line diff as plain text and warns it is text an Agent wrote', async () => {
      await open(contextRequest())

      const diff = container.querySelector('pre[aria-label="Changes to the context"]')!
      expect(diff.textContent).toContain('Use the production repo.')
      expect(diff.textContent).toContain('Use the staging repo.')
      expect(diff.textContent).toContain('<script>alert(1)</script>')
      // Text, never markup.
      expect(container.querySelector('script')).toBeNull()
      expect(container.textContent).toContain('text an Agent wrote')
    })

    test('has no duration to grant', async () => {
      await open(contextRequest())
      expect(container.querySelector('select')).toBeNull()
      expect(container.textContent).not.toContain('Grant access for')
    })

    test('is approved as filed when untouched', async () => {
      await open(contextRequest())
      const variables = await approved('Approve context change')
      expect(variables).not.toHaveProperty('action')
      expect(variables).not.toHaveProperty('durationSeconds')
    })

    test('the reviewer can edit the requested text before approving', async () => {
      await open(contextRequest())
      await click(container, 'Edit request')
      const text = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Requested context"]'
      )!
      expect(text.maxLength).toBe(16384)
      await type(text, '# Notes\nUse the staging repo.')

      expect(container.textContent).toContain('Your edits')
      const variables = await approved('Approve context change')
      expect(variables.action).toEqual({
        type: 'agent_workflow.context_update',
        version: 1,
        markdown: '# Notes\nUse the staging repo.',
      })
    })

    test('text over the cap cannot be approved', async () => {
      await open(contextRequest())
      await click(container, 'Edit request')
      await type(
        container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Requested context"]')!,
        'x'.repeat(16385)
      )
      expect(container.textContent).toContain('16,385 / 16,384: too long to save')
      expect(buttonNamed(container, 'Approve context change')!.disabled).toBe(true)
    })

    // Translation replaces the counter's text nodes, which React can't remove as the text shrinks
    test('text cut back to the cap is counted on a page the browser has translated', async () => {
      await open(contextRequest())
      await click(container, 'Edit request')
      const text = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Requested context"]'
      )!
      await type(text, 'x'.repeat(16385))
      const counter = text.closest('[id$="-edit"]')!.querySelector('p[aria-live]')!
      expect(counter.textContent).toBe('16,385 / 16,384: too long to save')

      translatePage(document.body)
      await type(text, 'x'.repeat(16384))

      expect(counter.textContent).toBe('16,384 / 16,384')
    })
  })

  describe('a new Connection', () => {
    const createWith = (durationSeconds: number | null): AgentActionRequest => ({
      ...base,
      connection: null,
      title: 'Add Connection: Example API',
      durationSeconds,
      action: { type: 'agent_connection.create', version: 1, serviceType: 'http', name: 'Example' },
      actionReview: {
        type: 'agent_connection.create',
        title: 'Add Connection: Example API',
        requiresSecret: true,
        current: null,
        requested: {
          name: 'Example',
          definition: {
            specVersion: 1,
            hosts: [{ match: 'exact', value: 'api.example.com' }],
            fields: [{ name: 'token', kind: 'secret', source: { type: 'sealed' } }],
            injections: [
              { type: 'header', name: 'Authorization', prefix: 'Bearer ', field: 'token' },
            ],
          },
          ...(durationSeconds ? { durationSeconds } : {}),
        },
      },
    })

    test('starts at the requested duration and offers until revoked', async () => {
      await open(createWith(28800))
      expect(select('-duration').value).toBe('8h')
      expect(options(select('-duration'))).toContain('forever')
      expect(container.textContent).toContain('asked for 8 hours')
    })

    test('a request with no duration starts at the organisation default', async () => {
      await open(createWith(null))
      expect(select('-duration').value).toBe('8h')
      // The hint is only for a duration the Agent named.
      expect(container.textContent).not.toContain('The Agent asked for')
    })

    test('a request with no duration and no default read yet holds Approve back', async () => {
      ;(useQuery as jest.Mock).mockImplementation((document) =>
        document === GetAgentSettings
          ? { data: undefined, loading: true }
          : { data: { serverPublicKey: 'key' } }
      )
      await open(createWith(null))
      expect(container.textContent).toContain('Reading the organisation default duration.')
      expect(buttonNamed(container, 'Approve and create')!.disabled).toBe(true)
    })

    test('an unusual request keeps its own value as "As requested"', async () => {
      await open(createWith(5400))
      expect(select('-duration').value).toBe('requested')
      expect(
        Array.from(select('-duration').options).find((option) => option.value === 'requested')!
          .textContent
      ).toBe('As requested (90 minutes)')
    })
  })

  describe('once resolved', () => {
    const resolved = (access: unknown, action = allowRequest()): AgentActionRequest => ({
      ...action,
      status: 'approved',
      appliedAction: action.action,
      access,
    })

    test('says what was asked and what was granted', async () => {
      await act(async () =>
        root.render(
          <AgentActionReview
            request={resolved({
              requestedDurationSeconds: 3600,
              grantedDurationSeconds: 28800,
              expiresAt: '2026-11-14T18:00:00Z',
            })}
          />
        )
      )
      expect(container.textContent).toContain('Asked for 1 hour.')
      expect(container.textContent).toContain('Granted 8 hours')
    })

    test('access granted until revoked says so', async () => {
      await act(async () =>
        root.render(
          <AgentActionReview
            request={resolved(
              { requestedDurationSeconds: 3600, grantedDurationSeconds: null, expiresAt: null },
              renewRequest()
            )}
          />
        )
      )
      expect(container.textContent).toContain('Granted until revoked.')
      expect(container.textContent).toContain('renewed')
    })

    test('a renewal of access with no end does not read as a short grant', async () => {
      const record = { requestedDurationSeconds: 900, grantedDurationSeconds: 900, expiresAt: null }
      const request = renewRequest()
      await act(async () =>
        root.render(
          <AgentActionReview
            request={{
              ...resolved(record, request),
              appliedAction: { ...(request.action as object), access: record },
            }}
          />
        )
      )
      expect(container.textContent).toContain('Access stays until revoked.')
      expect(container.textContent).not.toContain('Granted 15 minutes')
      // The access record the server adds is not a reviewer's edit.
      expect(container.textContent).not.toContain('Edited by the reviewer')
    })

    test('a denied allow does not read as allowed', async () => {
      await act(async () =>
        root.render(
          <AgentActionReview
            request={{ ...allowRequest(), status: 'denied', appliedAction: null }}
          />
        )
      )
      expect(container.textContent).not.toMatch(/Allowed .* for a limited time/)
      expect(container.textContent).toContain(
        'Asked to allow DELETE /repos/acme/x for a limited time.'
      )
    })
  })
})
