import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

import {
  ApiEnvironmentSyncEventStatusChoices as EventStatus,
  ApiEnvironmentSyncStatusChoices as Status,
  EnvironmentSyncType,
} from '@/apollo/graphql'

// Its queries and mutations aren't needed to open a sync at its runs
// react-syntax-highlighter ships ESM that Jest does not transform.
jest.mock('@/components/common/JsonBlock', () => ({ JsonBlock: () => null }))
jest.mock('@/components/syncing/SyncManagement', () => ({
  SyncManagement: () => <div>Sync settings</div>,
}))
jest.mock('@/graphql/queries/syncing/getAppSyncStatus.gql', () => 'GetAppSyncStatus', {
  virtual: true,
})
jest.mock('@/graphql/mutations/syncing/triggerSync.gql', () => 'TriggerSync', { virtual: true })
jest.mock('@/graphql/mutations/syncing/toggleSync.gql', () => 'ToggleSync', { virtual: true })
jest.mock('@/hooks/useAppPermissions', () => ({
  useAppPermissions: () => ({ hasPermission: () => true }),
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useMutation: () => [jest.fn(), { loading: false }],
}))

import { DeployControls, useDeployRun } from '@/components/environments/secrets/DeployControls'
import { SecretChanges } from '@/components/environments/secrets/DeployPreview'
import { EnvSyncsMenu } from '@/components/syncing/EnvSyncsMenu'
import { SyncList } from '@/components/syncing/SyncList'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
// Browser APIs Headless UI and the card use that jsdom lacks
const globals = globalThis as unknown as Record<string, unknown>
globals.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const elementPrototype = Element.prototype as unknown as Record<string, unknown>
elementPrototype.getAnimations ??= () => []
const scrolledIntoView: Element[] = []
elementPrototype.scrollIntoView = function (this: Element) {
  scrolledIntoView.push(this)
}

const SYNCS_HREF = '/acme/apps/app-1/syncing'
const production = { id: 'prod', name: 'Production', index: 0, updatedAt: '2026-06-01T09:00:00Z' }

const makeSync = (id: string, overrides: Partial<EnvironmentSyncType> = {}): EnvironmentSyncType =>
  ({
    id,
    isActive: true,
    status: Status.Completed,
    path: '/',
    lastSync: '2026-06-01T11:00:00Z',
    createdAt: '2026-05-01T00:00:00Z',
    options: JSON.stringify({ owner: 'acme', repo_name: 'example-app' }),
    serviceInfo: { id: 'github_actions', name: 'GitHub Actions' },
    authentication: { id: 'cred-1', name: 'GitHub' },
    environment: { ...production, app: { id: 'app-1', name: 'example-app' } },
    history: [],
    ...overrides,
  }) as unknown as EnvironmentSyncType

// Newest first, as the API sends them
const failedHistory = [
  {
    id: 'run-2',
    status: EventStatus.Failed,
    createdAt: '2026-06-01T11:00:00Z',
    completedAt: '2026-06-01T11:00:07Z',
    meta: JSON.stringify({ message: 'GitHub API error 403: Resource not accessible' }),
  },
  {
    id: 'run-1',
    status: EventStatus.Completed,
    createdAt: '2026-05-31T11:00:00Z',
    completedAt: '2026-05-31T11:00:07Z',
    meta: JSON.stringify({ message: 'Secrets synced successfully' }),
  },
] as unknown as EnvironmentSyncType['history']

describe('links to a sync', () => {
  let container: HTMLDivElement
  let root: Root

  const render = (element: React.ReactNode) => act(async () => root.render(element))
  const click = (element: Element) =>
    act(async () => {
      ;(element as HTMLElement).click()
    })
  // Panels and dialogs render into the page's body
  const syncLinks = () =>
    Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="?sync="]')).map((link) =>
      link.getAttribute('href')
    )
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-01T12:00:00Z'))
    scrolledIntoView.length = 0
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.useRealTimers()
  })

  it("links each sync in the deploy controls' list to its runs on the syncing tab", async () => {
    const syncs = [
      makeSync('sync-1', { status: Status.Failed }),
      makeSync('sync-2', {
        serviceInfo: { id: 'vercel', name: 'Vercel' } as never,
        options: JSON.stringify({ project: { name: 'example-app' }, environment: 'production' }),
      }),
    ]
    const Controls = () => (
      <DeployControls
        changes={{ changes: [], groups: [], kindCounts: [] } as unknown as SecretChanges}
        dirty={false}
        deploying={false}
        run={useDeployRun(syncs)}
        syncs={syncs}
        syncsByEnvId={new Map()}
        environments={[production] as never}
        manageSyncsHref={SYNCS_HREF}
        onReview={() => {}}
        onDiscard={() => {}}
        onDeploy={() => {}}
      />
    )
    await render(<Controls />)
    await click(container.querySelector('button[title="Syncs"]')!)

    expect(syncLinks()).toEqual([`${SYNCS_HREF}?sync=sync-1`, `${SYNCS_HREF}?sync=sync-2`])
  })

  it("links each sync in an env's syncs menu to its runs on the syncing tab", async () => {
    await render(
      <EnvSyncsMenu
        envName="Production"
        syncs={[makeSync('sync-1'), makeSync('sync-2')]}
        manageHref={SYNCS_HREF}
      />
    )
    await click(container.querySelector('button')!)

    expect(syncLinks()).toEqual([`${SYNCS_HREF}?sync=sync-1`, `${SYNCS_HREF}?sync=sync-2`])
  })

  const selectedTab = () =>
    dialog()?.querySelector('[role="tab"][aria-selected="true"]')?.textContent ?? ''
  const row = (syncId: string) =>
    container.querySelector(`li[data-sync-id="${syncId}"]`) as HTMLLIElement

  it("opens a linked sync at its history, with the latest run's log", async () => {
    await render(
      <SyncList
        syncs={[makeSync('sync-1', { history: failedHistory }), makeSync('sync-2')]}
        linkedSyncId="sync-1"
      />
    )

    expect(selectedTab()).toMatch(/^History/)
    expect(dialog()?.textContent).toContain('GitHub API error 403: Resource not accessible')
    // An earlier run's log stays closed
    expect(dialog()?.textContent).not.toContain('Secrets synced successfully')
    expect(scrolledIntoView).toEqual([row('sync-1')])
  })

  it('opens a sync at its settings when its link asks for them', async () => {
    await render(
      <SyncList
        syncs={[makeSync('sync-1', { history: failedHistory }), makeSync('sync-2')]}
        linkedSyncId="sync-1"
        linkedTab="settings"
      />
    )

    expect(selectedTab()).toBe('Settings')
    expect(scrolledIntoView).toEqual([row('sync-1')])
  })

  it('brings a linked sync into view once, not each time a search shows its row again', async () => {
    await render(
      <SyncList
        syncs={[makeSync('sync-1', { history: failedHistory }), makeSync('sync-2')]}
        linkedSyncId="sync-1"
      />
    )
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search syncs"]')!
    const search = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          value
        )
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })

    await search('nothing-like-this')
    expect(row('sync-1')).toBeNull()
    await search('')

    expect(row('sync-1')).not.toBeNull()
    expect(scrolledIntoView).toHaveLength(1)
  })

  it('leaves a sync that was not linked to closed', async () => {
    await render(<SyncList syncs={[makeSync('sync-1', { history: failedHistory })]} />)

    expect(dialog()).toBeNull()
    expect(scrolledIntoView).toEqual([])
  })

  it('opens a sync from its row at its settings', async () => {
    await render(<SyncList syncs={[makeSync('sync-1', { history: failedHistory })]} />)

    await click(row('sync-1').querySelector('button[title="Manage sync"]')!)

    expect(selectedTab()).toBe('Settings')
    expect(dialog()?.textContent).toContain('Sync settings')
  })

  it('stays closed once closed, as the syncs are polled again', async () => {
    const sync = makeSync('sync-1', { history: failedHistory })
    await render(<SyncList syncs={[sync]} linkedSyncId="sync-1" />)
    await click(dialog()!.querySelector('button[title="Close"]')!)
    await act(async () => jest.runAllTimers())
    expect(dialog()).toBeNull()

    await render(
      <SyncList syncs={[{ ...sync, lastSync: '2026-06-01T11:59:00Z' }]} linkedSyncId="sync-1" />
    )

    expect(dialog()).toBeNull()
  })

  it('keeps a sync open when a change moves it to another environment', async () => {
    const staging = { id: 'staging', name: 'Staging', index: 1 }
    const sync = makeSync('sync-1')
    await render(<SyncList syncs={[sync, makeSync('sync-2')]} />)
    await click(row('sync-1').querySelector('button[title="Manage sync"]')!)
    const opened = dialog()
    expect(opened).not.toBeNull()

    await render(
      <SyncList
        syncs={[
          { ...sync, environment: { ...staging, app: sync.environment.app } as never },
          makeSync('sync-2'),
        ]}
      />
    )

    expect(row('sync-1').closest('section')?.querySelector('h3')?.textContent).toBe('Staging')
    expect(dialog()).toBe(opened)
    expect(selectedTab()).toBe('Settings')
  })

  it("lists an app's syncs by environment, in the environments' order", async () => {
    const staging = { id: 'staging', name: 'Staging', index: 1 }
    await render(
      <SyncList
        syncs={[
          makeSync('sync-1', { environment: { ...staging, app: { id: 'app-1' } } as never }),
          makeSync('sync-2'),
        ]}
      />
    )

    const groups = Array.from(container.querySelectorAll('section h3')).map((h) => h.textContent)
    expect(groups).toEqual(['Production', 'Staging'])
  })
})
