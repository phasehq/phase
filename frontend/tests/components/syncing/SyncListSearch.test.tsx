import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { ApiEnvironmentSyncStatusChoices as Status, EnvironmentSyncType } from '@/apollo/graphql'

// react-syntax-highlighter ships ESM that Jest does not transform.
jest.mock('@/components/common/JsonBlock', () => ({ JsonBlock: () => null }))
jest.mock('@/components/syncing/SyncManagement', () => ({
  SyncManagement: () => <div>Sync settings</div>,
}))
jest.mock('@/graphql/queries/syncing/getAppSyncStatus.gql', () => 'GetAppSyncStatus')
jest.mock('@/graphql/mutations/syncing/triggerSync.gql', () => 'TriggerSync')
jest.mock('@/graphql/mutations/syncing/toggleSync.gql', () => 'ToggleSync')
jest.mock('@/hooks/useAppPermissions', () => ({
  useAppPermissions: () => ({ hasPermission: () => true }),
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useMutation: () => [jest.fn(), { loading: false }],
}))

import { groupSyncs, SyncList } from '@/components/syncing/SyncList'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
// Browser APIs Headless UI uses that jsdom lacks
const globals = globalThis as unknown as Record<string, unknown>
globals.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const elementPrototype = Element.prototype as unknown as Record<string, unknown>
elementPrototype.getAnimations ??= () => []
elementPrototype.scrollIntoView ??= () => {}

const makeSync = (id: string, env: string, status: Status) =>
  ({
    id,
    isActive: true,
    status,
    path: '/',
    createdAt: '2026-05-01T00:00:00Z',
    options: JSON.stringify({ worker_name: id }),
    serviceInfo: { id: 'cloudflare_workers', name: 'Cloudflare Workers' },
    authentication: { id: 'cred-1', name: 'Cloudflare' },
    environment: { id: env, name: env, index: 0, app: { id: 'app-1', name: 'web' } },
    history: [],
  }) as unknown as EnvironmentSyncType

describe('groupSyncs', () => {
  const inApp = (id: string, app: string, env: string, index: number) => {
    const sync = makeSync(id, env, Status.Completed)
    return {
      ...sync,
      environment: { ...sync.environment, id: `${app}-${env}`, index, app: { id: app, name: app } },
    } as EnvironmentSyncType
  }
  const grouped = (syncs: EnvironmentSyncType[], groupBy: 'env' | 'app') =>
    groupSyncs(syncs, groupBy).map((group) => [group.label, group.syncs.map(({ id }) => id)])

  it("lists an organisation's by app name and environment, wherever the server has them", () => {
    const syncs = [
      inApp('web-prod', 'web', 'Production', 2),
      inApp('api-prod', 'api', 'Production', 2),
      inApp('web-dev-1', 'web', 'Development', 0),
      inApp('api-staging', 'api', 'Staging', 1),
      inApp('web-dev-2', 'web', 'Development', 0),
    ]
    const expected = [
      ['api', ['api-staging', 'api-prod']],
      ['web', ['web-dev-1', 'web-dev-2', 'web-prod']],
    ]
    expect(grouped(syncs, 'app')).toEqual(expected)
    // As after a run has moved the first to the end
    expect(grouped([...syncs.slice(1), syncs[0]], 'app')).toEqual(expected)
  })

  it("lists an app's by environment, in the order of its environments", () => {
    expect(
      grouped(
        [
          inApp('prod', 'web', 'Production', 2),
          inApp('dev-1', 'web', 'Development', 0),
          inApp('dev-2', 'web', 'Development', 0),
        ],
        'env'
      )
    ).toEqual([
      ['Development', ['dev-1', 'dev-2']],
      ['Production', ['prod']],
    ])
  })
})

describe('SyncList search', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  const render = (syncs: EnvironmentSyncType[]) =>
    act(async () => root.render(<SyncList syncs={syncs} />))
  const rows = () =>
    Array.from(container.querySelectorAll('[data-sync-id]')).map((row) =>
      row.getAttribute('data-sync-id')
    )
  const input = () => container.querySelector<HTMLInputElement>('input[aria-label="Search syncs"]')
  const search = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input(),
        value
      )
      input()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
  const click = (element: Element | null | undefined) =>
    act(async () => (element as HTMLElement).click())
  const button = (text: string) =>
    Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]')).find((element) =>
      element.textContent?.startsWith(text)
    )

  const api = makeSync('api', 'Development', Status.Failed)
  const site = makeSync('site', 'Production', Status.Completed)

  it('narrows the list as you type, and shows everything again', async () => {
    await render([api, site])
    expect(rows()).toEqual(['api', 'site'])

    await search('production')
    expect(rows()).toEqual(['site'])
    expect(container.textContent).toContain('1 of 2 syncs')

    await search('nothing')
    expect(rows()).toEqual([])
    await click(button('Show all syncs'))
    expect(rows()).toEqual(['api', 'site'])
    expect(input()!.value).toBe('')
  })

  it('offers only the filters that would narrow the list', async () => {
    await render([api, site])
    await click(button('Filter'))
    // Not by service, app or folder, which both syncs share
    const headings = Array.from(
      container.querySelectorAll('[id^="headlessui-popover-panel"] > div:not([role])'),
      (heading) => heading.textContent
    )
    expect(headings).toEqual(['Statusis:', 'Environmentenv:'])

    await click(button('Failing'))
    expect(rows()).toEqual(['api'])
  })

  it("keeps a sync's dialog open when it stops matching", async () => {
    await render([api, site])
    await search('is:failing')
    await click(container.querySelector('[data-sync-id="api"] button'))
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()

    await render([{ ...api, status: Status.Queued }, site])

    expect(rows()).toEqual([])
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  })

  it("isn't there for a single sync, unless it's what hides it", async () => {
    await render([api])
    expect(input()).toBeNull()

    await render([api, site])
    await search('site')
    await render([api])
    expect(rows()).toEqual([])
    expect(input()).not.toBeNull()
  })
})
