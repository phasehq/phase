import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

import {
  ApiEnvironmentSyncEventStatusChoices as EventStatus,
  ApiEnvironmentSyncStatusChoices as Status,
  EnvironmentSyncType,
} from '@/apollo/graphql'

// Its queries and mutations aren't needed to open a sync at its runs
jest.mock('@/components/syncing/SyncManagement', () => ({
  SyncManagement: () => <div>Sync settings</div>,
}))

import { DeployControls, useDeployRun } from '@/components/environments/secrets/DeployControls'
import { SecretChanges } from '@/components/environments/secrets/DeployPreview'
import { EnvSyncsMenu } from '@/components/syncing/EnvSyncsMenu'
import { SyncCard } from '@/components/syncing/SyncCard'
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

  it("opens a linked sync at its history, with the latest run's log", async () => {
    await render(
      <SyncCard sync={makeSync('sync-1', { history: failedHistory })} showManageButton linked />
    )

    expect(dialog()?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'History'
    )
    expect(dialog()?.textContent).toContain('GitHub API error 403: Resource not accessible')
    // An earlier run's log stays closed
    expect(dialog()?.textContent).not.toContain('Secrets synced successfully')
    expect(scrolledIntoView).toEqual([container.firstElementChild])
  })

  it('leaves a sync that was not linked to closed', async () => {
    await render(
      <SyncCard sync={makeSync('sync-1', { history: failedHistory })} showManageButton />
    )

    expect(dialog()).toBeNull()
    expect(scrolledIntoView).toEqual([])
  })

  it('stays closed once closed, as the syncs are polled again', async () => {
    const sync = makeSync('sync-1', { history: failedHistory })
    await render(<SyncCard sync={sync} showManageButton linked />)
    // The close button sits in the dialog's title
    await click(dialog()!.querySelector('button')!)
    await act(async () => jest.runAllTimers())
    expect(dialog()).toBeNull()

    await render(
      <SyncCard sync={{ ...sync, lastSync: '2026-06-01T11:59:00Z' }} showManageButton linked />
    )

    expect(dialog()).toBeNull()
  })
})
