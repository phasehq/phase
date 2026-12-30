import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

const documents = {
  GetSecretTags: 'GetSecretTags',
  GetSecretTagsWithUsage: 'GetSecretTagsWithUsage',
  CreateNewSecretTag: 'CreateNewSecretTag',
  UpdateSecretTagOp: 'UpdateSecretTagOp',
  DeleteSecretTagOp: 'DeleteSecretTagOp',
  MergeSecretTagsOp: 'MergeSecretTagsOp',
}

jest.mock(
  '@/graphql/queries/secrets/getSecretTags.gql',
  () => ({ GetSecretTags: 'GetSecretTags' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/queries/secrets/getSecretTagsWithUsage.gql',
  () => ({ GetSecretTagsWithUsage: 'GetSecretTagsWithUsage' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/environments/createSecretTag.gql',
  () => ({ CreateNewSecretTag: 'CreateNewSecretTag' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/tags/updateSecretTag.gql',
  () => ({ UpdateSecretTagOp: 'UpdateSecretTagOp' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/tags/deleteSecretTag.gql',
  () => ({ DeleteSecretTagOp: 'DeleteSecretTagOp' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/tags/mergeSecretTags.gql',
  () => ({ MergeSecretTagsOp: 'MergeSecretTagsOp' }),
  { virtual: true }
)

const mockMutations: Record<string, jest.Mock> = {}
let mockTags: object[] = []
jest.mock('@apollo/client', () => ({
  useQuery: () => ({ data: { secretTags: mockTags }, loading: false }),
  useMutation: (document: string) => {
    mockMutations[document] ??= jest.fn().mockResolvedValue({ data: {} })
    return [mockMutations[document], { loading: false }]
  },
}))
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

let mockTagPermissions: string[] = []
jest.mock('@/contexts/organisationContext', () => {
  const { createContext } = jest.requireActual('react')
  return {
    organisationContext: createContext({
      get activeOrganisation() {
        return {
          id: 'org-1',
          name: 'acme',
          role: {
            permissions: JSON.stringify({
              permissions: { Tags: mockTagPermissions },
              app_permissions: {},
            }),
          },
        }
      },
    }),
  }
})

import { TagManager } from '@/components/settings/tags/TagManager'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const tag = (id: string, name: string, secretCount = 0, appCount = 0) => ({
  id,
  name,
  color: '#ef4444',
  createdAt: '2026-01-01T00:00:00Z',
  secretCount,
  appCount,
})

describe('TagManager', () => {
  let container: HTMLDivElement
  let root: Root

  const render = () => act(async () => root.render(<TagManager />))
  const rows = () => Array.from(container.querySelectorAll<HTMLElement>('tbody tr'))
  const row = (name: string) => rows().find((r) => r.textContent!.startsWith(name))!
  const names = () => rows().map((r) => r.querySelector('td')!.textContent)
  const buttonIn = (within: ParentNode, text: string) =>
    Array.from(within.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === text
    )!
  const click = (button: HTMLElement) => act(async () => button.click())
  // The dialog renders into the page's body
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
  const type = (input: HTMLInputElement, value: string) =>
    act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setValue.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  const refetched = {
    refetchQueries: [
      { query: documents.GetSecretTagsWithUsage, variables: { orgId: 'org-1' } },
      { query: documents.GetSecretTags, variables: { orgId: 'org-1' } },
    ],
    awaitRefetchQueries: true,
  }

  beforeEach(() => {
    mockTags = [tag('db', 'database', 12, 3), tag('api', 'api', 1, 1), tag('old', 'legacy')]
    mockTagPermissions = ['update', 'delete']
    Object.values(mockMutations).forEach((mutation) => mutation.mockClear())
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('lists each tag by name with where it is used', async () => {
    await render()
    expect(rows().map((r) => Array.from(r.querySelectorAll('td'), (td) => td.textContent))).toEqual(
      [
        ['api', '1 secret in 1 app', expect.any(String), 'EditMergeDelete'],
        ['database', '12 secrets in 3 apps', expect.any(String), 'EditMergeDelete'],
        ['legacy', 'Not in use', expect.any(String), 'EditMergeDelete'],
      ]
    )
  })

  it('sorts by a column when its heading is pressed, and the other way when pressed again', async () => {
    await render()
    const usedBy = buttonIn(container.querySelector('thead')!, 'Used by')
    await click(usedBy)
    expect(names()).toEqual(['legacy', 'api', 'database'])
    await click(usedBy)
    expect(names()).toEqual(['database', 'api', 'legacy'])
  })

  it('filters the list by name', async () => {
    await render()
    await type(container.querySelector<HTMLInputElement>('input[aria-label="Search tags"]')!, 'A')
    expect(names()).toEqual(['api', 'database', 'legacy'])
    await type(
      container.querySelector<HTMLInputElement>('input[aria-label="Search tags"]')!,
      'DATA'
    )
    expect(names()).toEqual(['database'])
    await type(container.querySelector<HTMLInputElement>('input[aria-label="Search tags"]')!, 'zzz')
    expect(rows()).toEqual([])
    expect(container.textContent).toContain('No tags match "zzz"')
  })

  it('offers only what the role allows', async () => {
    mockTagPermissions = ['update']
    await render()
    expect(row('api').querySelector('td:last-child')!.textContent).toBe('Edit')

    mockTagPermissions = []
    await render()
    expect(row('api').querySelector('td:last-child')!.textContent).toBe('')
    expect(container.textContent).toContain(
      'Your role can create tags, but not rename, merge or delete them.'
    )
    expect(buttonIn(container, 'New tag')).toBeDefined()
  })

  it('marks tags whose names differ only by letter case', async () => {
    mockTags = [tag('1', 'Database'), tag('2', 'database'), tag('3', 'api')]
    await render()
    expect(names()).toEqual(['api', 'DatabaseDuplicate name', 'databaseDuplicate name'])
  })

  it('renames a tag, sending only what changed', async () => {
    await render()
    await click(buttonIn(row('legacy'), 'Edit'))
    const save = () => buttonIn(dialog(), 'Save')
    expect(save().disabled).toBe(true)

    await type(dialog().querySelector('input')!, '  deprecated  ')
    await click(save())

    expect(mockMutations[documents.UpdateSecretTagOp]).toHaveBeenCalledWith({
      variables: { tagId: 'old', name: 'deprecated', color: undefined },
      ...refetched,
    })
  })

  it('warns that a rename changes the name CLI and API filters use, for a tag in use', async () => {
    await render()
    await click(buttonIn(row('database'), 'Edit'))
    await type(dialog().querySelector('input')!, 'db')
    expect(dialog().textContent).toContain(
      'CLI and API requests that filter by "database" need to use the new name.'
    )
  })

  it('refuses a name another tag has, and offers to merge into that tag instead', async () => {
    await render()
    await click(buttonIn(row('legacy'), 'Edit'))
    await type(dialog().querySelector('input')!, 'DATABASE')

    expect(dialog().textContent).toContain('A tag named "database" already exists.')
    expect(buttonIn(dialog(), 'Save').disabled).toBe(true)

    await click(buttonIn(dialog(), 'Merge "legacy" into it instead'))
    await click(buttonIn(document.body, 'Merge tags'))

    expect(mockMutations[documents.UpdateSecretTagOp]).not.toHaveBeenCalled()
    expect(mockMutations[documents.MergeSecretTagsOp]).toHaveBeenCalledWith({
      variables: { sourceTagIds: ['old'], targetTagId: 'db' },
      ...refetched,
    })
  })

  it('merges a tag into the one chosen, once one is chosen', async () => {
    await render()
    await click(buttonIn(row('api'), 'Merge'))
    const merge = () => buttonIn(dialog(), 'Merge tags')
    expect(merge().disabled).toBe(true)

    await click(dialog().querySelector<HTMLElement>('button[aria-haspopup="listbox"]')!)
    const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
    expect(options.map((option) => option.textContent)).toEqual([
      'database12 secrets',
      'legacy0 secrets',
    ])
    await click(options[0])

    expect(dialog().textContent).toContain(
      '1 secret tagged "api" will be tagged "database" instead. "api" will then be deleted.'
    )
    await click(merge())
    expect(mockMutations[documents.MergeSecretTagsOp]).toHaveBeenCalledWith({
      variables: { sourceTagIds: ['api'], targetTagId: 'db' },
      ...refetched,
    })
  })

  it('says how many secrets lose a tag before deleting it', async () => {
    await render()
    await click(buttonIn(row('database'), 'Delete'))
    expect(dialog().textContent).toContain(
      'This tag is on 12 secrets in 3 apps, and will be removed from all of them.'
    )

    await click(buttonIn(dialog(), 'Delete tag'))
    expect(mockMutations[documents.DeleteSecretTagOp]).toHaveBeenCalledWith({
      variables: { tagId: 'db' },
      ...refetched,
    })
  })

  it('creates a tag with a clean name, and refuses a name that is taken', async () => {
    await render()
    await click(buttonIn(container, 'New tag'))
    const create = () => buttonIn(dialog(), 'Create tag')
    expect(create().disabled).toBe(true)

    await type(dialog().querySelector('input')!, 'Api')
    expect(dialog().textContent).toContain('A tag named "api" already exists.')
    expect(create().disabled).toBe(true)

    await type(dialog().querySelector('input')!, ' payment   gateway ')
    await click(create())
    expect(mockMutations[documents.CreateNewSecretTag]).toHaveBeenCalledWith({
      variables: { orgId: 'org-1', name: 'payment gateway', color: expect.stringMatching(/^#/) },
      ...refetched,
    })
  })

  it('invites a first tag when there are none', async () => {
    mockTags = []
    await render()
    expect(container.textContent).toContain('No tags yet')
    expect(container.querySelector('table')).toBeNull()
    expect(buttonIn(container, 'New tag')).toBeDefined()
  })
})
