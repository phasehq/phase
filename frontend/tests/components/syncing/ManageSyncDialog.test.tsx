import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { ApiEnvironmentSyncStatusChoices as Status, EnvironmentSyncType } from '@/apollo/graphql'

let mockTriggering = false

// react-syntax-highlighter ships ESM that Jest does not transform.
jest.mock('@/components/common/JsonBlock', () => ({ JsonBlock: () => null }))
jest.mock('@/components/syncing/SyncManagement', () => ({ SyncManagement: () => null }))
jest.mock('@/graphql/queries/syncing/getAppSyncStatus.gql', () => 'GetAppSyncStatus')
jest.mock('@/graphql/mutations/syncing/triggerSync.gql', () => 'TriggerSync')
jest.mock('@/graphql/mutations/syncing/toggleSync.gql', () => 'ToggleSync')
jest.mock('@/hooks/useAppPermissions', () => ({
  useAppPermissions: () => ({ hasPermission: () => true }),
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useMutation: (document: string) => [
    jest.fn(),
    { loading: document === 'TriggerSync' && mockTriggering },
  ],
}))

import { ManageSyncDialog } from '@/components/syncing/ManageSyncDialog'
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

describe('ManageSyncDialog', () => {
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

  it.each([
    ['is idle', Status.Completed, false, 'Sync now'],
    ['is being triggered', Status.Completed, true, 'Syncing'],
    ['is queued', Status.Queued, false, 'Syncing'],
    ['is running', Status.InProgress, false, 'Syncing'],
  ])('labels the sync button when the sync %s', async (_, status, triggering, label) => {
    mockTriggering = triggering
    const sync = {
      id: 'sync-1',
      isActive: true,
      status,
      path: '/',
      options: '{}',
      createdAt: '2026-05-01T00:00:00Z',
      serviceInfo: { id: 'vercel', name: 'Vercel' },
      environment: { id: 'prod', name: 'Production', app: { id: 'app-1', name: 'web' } },
      history: [],
    } as unknown as EnvironmentSyncType
    await act(async () => root.render(<ManageSyncDialog sync={sync} openAt="history" />))

    const button = Array.from(document.querySelectorAll('button')).find((element) =>
      element.textContent?.endsWith(label)
    ) as HTMLButtonElement
    expect(button.disabled).toBe(label === 'Syncing')
  })
})
