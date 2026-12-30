import { act, createRef } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { EnvironmentSyncType } from '@/apollo/graphql'

const mockDeleteSync = jest.fn()

jest.mock('@/graphql/mutations/syncing/deleteSync.gql', () => 'DeleteSync')
jest.mock('@/graphql/queries/syncing/getAppSyncStatus.gql', () => 'GetAppSyncStatus')
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useMutation: () => [mockDeleteSync],
}))

import { DeleteSyncDialog, DeleteSyncDialogHandle } from '@/components/syncing/DeleteSyncDialog'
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

const sync = {
  __typename: 'EnvironmentSyncType',
  id: 'sync-1',
  serviceInfo: { id: 'vercel', name: 'Vercel' },
  environment: { id: 'prod', name: 'Production', app: { id: 'app-1', name: 'web' } },
} as unknown as EnvironmentSyncType

describe('DeleteSyncDialog', () => {
  let container: HTMLDivElement
  let root: Root

  const deleteButton = () =>
    Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Delete'
    )!

  const open = async () => {
    const dialog = createRef<DeleteSyncDialogHandle>()
    await act(async () => root.render(<DeleteSyncDialog ref={dialog} sync={sync} />))
    await act(async () => dialog.current!.openModal())
  }

  beforeEach(() => {
    mockDeleteSync.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('takes a deleted sync out of every list, and is not there to click again', async () => {
    mockDeleteSync.mockResolvedValue({})
    await open()
    const button = deleteButton()

    await act(async () => button.click())

    const { variables, refetchQueries, update } = mockDeleteSync.mock.calls[0][0]
    expect(variables).toEqual({ syncId: 'sync-1' })
    expect(refetchQueries).toEqual([{ query: 'GetAppSyncStatus', variables: { appId: 'app-1' } }])

    const cache = {
      identify: jest.fn(() => 'EnvironmentSyncType:sync-1'),
      evict: jest.fn(),
      gc: jest.fn(),
    }
    update(cache)
    expect(cache.identify).toHaveBeenCalledWith(sync)
    expect(cache.evict).toHaveBeenCalledWith({ id: 'EnvironmentSyncType:sync-1' })

    expect(button.disabled).toBe(true)
  })

  it('can be asked again when the sync could not be deleted', async () => {
    mockDeleteSync.mockRejectedValue(new Error('No connection'))
    await open()
    const button = deleteButton()

    await act(async () => button.click())

    expect(button.disabled).toBe(false)
  })
})
