import { act, FormEvent } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { EnvironmentSyncType } from '@/apollo/graphql'
import { SyncFormFooter, SyncFormLoading } from '@/components/syncing/SyncFormParts'

const mockSubmit = jest.fn((event: FormEvent) => event.preventDefault())
let mockLoading = false
let mockPermissions = ['read', 'update', 'delete']

jest.mock('@/components/syncing/SyncForm', () => ({
  hasSyncForm: () => true,
  SyncForm: () =>
    mockLoading ? (
      <SyncFormLoading />
    ) : (
      <form onSubmit={mockSubmit}>
        <SyncFormFooter onSettings editing unchanged={false} loading={false} />
      </form>
    ),
}))
jest.mock('@/components/syncing/SyncPathInput', () => ({ SyncPathInput: () => null }))
jest.mock('@/graphql/queries/syncing/getAppSyncStatus.gql', () => 'GetAppSyncStatus')
jest.mock('@/graphql/mutations/syncing/deleteSync.gql', () => 'DeleteSync')
jest.mock('@/graphql/queries/secrets/getAppEnvironments.gql', () => 'GetAppEnvironments')
jest.mock('@/graphql/mutations/syncing/updateSync.gql', () => 'UpdateSyncSettings')
jest.mock('@/hooks/useAppPermissions', () => ({
  useAppPermissions: () => ({
    hasPermission: (_: string, action: string) => mockPermissions.includes(action),
  }),
}))
jest.mock('@apollo/client', () => ({ useMutation: () => [jest.fn(), { loading: false }] }))

import { SyncManagement } from '@/components/syncing/SyncManagement'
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
  id: 'sync-1',
  path: '/',
  options: '{}',
  createdAt: '2026-05-01T00:00:00Z',
  serviceInfo: { id: 'vercel', name: 'Vercel' },
  environment: { id: 'prod', name: 'Production', app: { id: 'app-1', name: 'web' } },
} as unknown as EnvironmentSyncType

describe('SyncManagement', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    jest.clearAllMocks()
    mockLoading = false
    mockPermissions = ['read', 'update', 'delete']
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  const render = () => act(async () => root.render(<SyncManagement sync={{ ...sync }} />))
  const buttons = () => Array.from(container.querySelectorAll('button'))
  const dialog = () => document.querySelector('[role="dialog"]')

  it('puts Delete at the other end of the row from Save, without it submitting the form', async () => {
    await render()
    const [deleteButton, saveButton] = buttons()
    expect(buttons().map((button) => button.textContent)).toEqual(['Delete sync', 'Save'])
    // The row's first and last items
    const row = saveButton.parentElement!
    expect(row.lastElementChild).toBe(saveButton)
    expect(row.firstElementChild!.contains(deleteButton)).toBe(true)

    await act(async () => deleteButton.click())

    expect(mockSubmit).not.toHaveBeenCalled()
    expect(dialog()?.textContent).toContain('Phase will stop sending the secrets in Production')
  })

  it('keeps the delete dialog open when the settings finish loading', async () => {
    mockLoading = true
    await render()
    expect(buttons().map((button) => button.textContent)).toEqual(['Delete sync'])
    await act(async () => buttons()[0].click())

    mockLoading = false
    await render()

    expect(dialog()).not.toBeNull()
  })

  it('still offers Delete to someone who can only delete', async () => {
    mockPermissions = ['read', 'delete']
    await render()
    expect(buttons().map((button) => button.textContent)).toEqual(['Delete sync'])
  })

  it('leaves Delete out for someone who can only edit', async () => {
    mockPermissions = ['read', 'update']
    await render()
    expect(buttons().map((button) => button.textContent)).toEqual(['Save'])
  })
})
