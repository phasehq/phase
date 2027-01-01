import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

jest.mock('@/apollo/client', () => ({ graphQlClient: {} }))
jest.mock('@/graphql/mutations/createApp.gql', () => ({ CreateApplication: {} }), {
  virtual: true,
})
jest.mock(
  '@/graphql/mutations/environments/initAppEnvironments.gql',
  () => ({ InitAppEnvironments: {} }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/environments/bulkProcessSecrets.gql',
  () => ({ BulkProcessSecrets: {} }),
  { virtual: true }
)
jest.mock('@/graphql/queries/secrets/getAppEnvironments.gql', () => ({ GetAppEnvironments: {} }), {
  virtual: true,
})
jest.mock('@/graphql/queries/getApps.gql', () => ({ GetApps: {} }), { virtual: true })
jest.mock('@/graphql/mutations/apps/updateAppInfo.gql', () => ({ UpdateAppInfoOp: {} }), {
  virtual: true,
})
jest.mock('@/utils/crypto', () => ({}))
jest.mock('@/contexts/organisationContext', () => {
  const { createContext } = jest.requireActual('react')
  return { organisationContext: createContext({ activeOrganisation: null }) }
})
jest.mock('@/utils/access/permissions', () => ({ userHasPermission: () => true }))
jest.mock('@/components/apps/AppCard', () => ({
  AppCard: ({ app }: { app: { name: string } }) => <div data-testid="app">{app.name}</div>,
}))
jest.mock('@/components/apps/AppCardSkeleton', () => ({
  __esModule: true,
  default: () => null,
}))

import { AppType } from '@/apollo/graphql'
import { AppsView } from '@/components/apps/AppsView'
import { getSavedAppSort, saveAppSort } from '@/utils/app'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
// jsdom has no Web Animations; the menu's transition asks for them.
Element.prototype.getAnimations = () => []

const SORT_KEY = 'apps-sort'

const app = (name: string, updatedAt: string) =>
  ({
    id: name,
    name,
    createdAt: updatedAt,
    updatedAt,
    members: [],
    serviceAccounts: [],
    environments: [],
  }) as unknown as AppType

// Newest first: zulu, alpha, mike
const apps = [
  app('mike', '2026-01-01T00:00:00Z'),
  app('zulu', '2026-03-01T00:00:00Z'),
  app('alpha', '2026-02-01T00:00:00Z'),
]

describe('saved app sort', () => {
  beforeEach(() => localStorage.clear())

  it('returns null when nothing is saved', () => {
    expect(getSavedAppSort()).toBeNull()
  })

  it('round-trips a field and direction', () => {
    saveAppSort('-name')
    expect(localStorage.getItem(SORT_KEY)).toBe('-name')
    expect(getSavedAppSort()).toBe('-name')
  })

  it('ignores a value that is not a sort option', () => {
    localStorage.setItem(SORT_KEY, 'bogus')
    expect(getSavedAppSort()).toBeNull()
  })
})

describe('AppsView sort', () => {
  let container: HTMLDivElement
  let root: Root

  const names = () =>
    Array.from(container.querySelectorAll('[data-testid="app"]')).map((el) => el.textContent)

  const button = (label: string) =>
    Array.from(container.querySelectorAll('button')).find((candidate) =>
      candidate.textContent?.trim().startsWith(label)
    )!

  const click = async (label: string) => {
    await act(async () => {
      button(label).click()
    })
  }

  const render = async () => {
    await act(async () => {
      root.render(<AppsView apps={apps} loading={false} />)
    })
  }

  beforeEach(() => {
    localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('sorts by last updated when nothing is saved', async () => {
    await render()

    expect(names()).toEqual(['zulu', 'alpha', 'mike'])
    expect(button('Sort:').textContent).toContain('Updated')
  })

  it('restores the saved sort', async () => {
    localStorage.setItem(SORT_KEY, 'name')
    await render()

    expect(names()).toEqual(['alpha', 'mike', 'zulu'])
    expect(button('Sort:').textContent).toContain('Name')
  })

  it('falls back to last updated for an invalid saved value', async () => {
    localStorage.setItem(SORT_KEY, 'bogus')
    await render()

    expect(names()).toEqual(['zulu', 'alpha', 'mike'])
  })

  it('saves the field and the direction when the sort changes', async () => {
    await render()

    await click('Sort:')
    await click('Name')
    expect(localStorage.getItem(SORT_KEY)).toBe('name')
    expect(names()).toEqual(['alpha', 'mike', 'zulu'])

    await click('Sort:')
    await click('Name')
    expect(localStorage.getItem(SORT_KEY)).toBe('-name')
    expect(names()).toEqual(['zulu', 'mike', 'alpha'])
  })
})
