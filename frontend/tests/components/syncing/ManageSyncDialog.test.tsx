import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { ApiEnvironmentSyncStatusChoices as Status, EnvironmentSyncType } from '@/apollo/graphql'

let mockTriggering = false
const mockMutate = jest.fn()

// react-syntax-highlighter ships ESM that Jest does not transform.
jest.mock('@/components/common/JsonBlock', () => ({ JsonBlock: () => null }))
jest.mock('@/components/syncing/SyncManagement', () => ({
  SyncManagement: () => <input aria-label="A setting" />,
}))
jest.mock('@/graphql/queries/syncing/getAppSyncStatus.gql', () => 'GetAppSyncStatus')
jest.mock('@/graphql/mutations/syncing/triggerSync.gql', () => 'TriggerSync')
jest.mock('@/graphql/mutations/syncing/toggleSync.gql', () => 'ToggleSync')
jest.mock('@/hooks/useAppPermissions', () => ({
  useAppPermissions: () => ({ hasPermission: () => true }),
}))
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useMutation: (document: string) => [
    (options: object) => mockMutate(document, options),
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
    ['Pause', 'ToggleSync'],
    ['Sync now', 'TriggerSync'],
  ])('stays busy after %s until the sync has been read again', async (label, mutation) => {
    mockTriggering = false
    mockMutate.mockReset()
    const sync = {
      id: 'sync-1',
      isActive: true,
      status: Status.Completed,
      path: '/',
      options: '{}',
      createdAt: '2026-05-01T00:00:00Z',
      serviceInfo: { id: 'vercel', name: 'Vercel' },
      environment: { id: 'prod', name: 'Production', app: { id: 'app-1', name: 'web' } },
      history: [],
    } as unknown as EnvironmentSyncType
    await act(async () => root.render(<ManageSyncDialog sync={sync} openAt="history" />))

    const button = Array.from(document.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === label
    )!
    await act(async () => button.click())

    expect(mockMutate).toHaveBeenCalledWith(mutation, {
      variables: { syncId: 'sync-1' },
      refetchQueries: [{ query: 'GetAppSyncStatus', variables: { appId: 'app-1' } }],
      awaitRefetchQueries: true,
    })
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

  it('keeps unsaved settings through a look at the history', async () => {
    const sync = {
      id: 'sync-1',
      isActive: true,
      status: Status.Completed,
      path: '/',
      options: '{}',
      createdAt: '2026-05-01T00:00:00Z',
      serviceInfo: { id: 'vercel', name: 'Vercel' },
      environment: { id: 'prod', name: 'Production', app: { id: 'app-1', name: 'web' } },
      history: [],
    } as unknown as EnvironmentSyncType
    await act(async () => root.render(<ManageSyncDialog sync={sync} openAt="settings" />))
    const setting = () => document.querySelector<HTMLInputElement>('input[aria-label="A setting"]')
    const tab = (name: string) =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]')).find((element) =>
        element.textContent?.startsWith(name)
      )!

    setting()!.value = 'edited'
    await act(async () => tab('History').click())
    await act(async () => tab('Settings').click())

    expect(setting()!.value).toBe('edited')
  })

  it("doesn't load the settings of a sync opened at its history until they're shown", async () => {
    const sync = {
      id: 'sync-1',
      isActive: true,
      status: Status.Completed,
      path: '/',
      options: '{}',
      createdAt: '2026-05-01T00:00:00Z',
      serviceInfo: { id: 'vercel', name: 'Vercel' },
      environment: { id: 'prod', name: 'Production', app: { id: 'app-1', name: 'web' } },
      history: [],
    } as unknown as EnvironmentSyncType
    await act(async () => root.render(<ManageSyncDialog sync={sync} openAt="history" />))

    expect(document.querySelector('input[aria-label="A setting"]')).toBeNull()
  })
})
