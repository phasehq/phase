import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { EnvironmentType, SecretTagType } from '@/apollo/graphql'

jest.mock(
  '@/graphql/queries/secrets/getSecretTags.gql',
  () => ({ GetSecretTags: 'GetSecretTags' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/environments/createSecretTag.gql',
  () => ({ CreateNewSecretTag: 'CreateNewSecretTag' }),
  { virtual: true }
)
// Answers as the server does: the tag as it was made
const mockCreateTag = jest.fn(async ({ variables }: { variables: Record<string, string> }) => ({
  data: {
    createSecretTag: { tag: { id: 'new', name: variables.name, color: variables.color } },
  },
}))
jest.mock('@apollo/client', () => {
  const secretTags = ['pii', 'ops', 'payments'].map((id) => ({ id, name: id, color: '#888' }))
  return {
    useLazyQuery: () => [jest.fn(), { data: { secretTags } }],
    useMutation: () => [mockCreateTag, { loading: false }],
  }
})
jest.mock('@/contexts/organisationContext', () => {
  const { createContext } = jest.requireActual('react')
  return {
    organisationContext: createContext({ activeOrganisation: { id: 'org-1', name: 'acme' } }),
  }
})

import { EnvTags, TagsDialog } from '@/components/environments/secrets/TagsDialog'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const dev = { id: 'dev', name: 'Development' } as EnvironmentType
const staging = { id: 'staging', name: 'Staging' } as EnvironmentType
const tag = (id: string) => ({ id, name: id, color: '#888' }) as SecretTagType
const [pii, ops, payments] = [tag('pii'), tag('ops'), tag('payments')]

describe('TagsDialog', () => {
  let container: HTMLDivElement
  let root: Root
  const onChange = jest.fn()

  const render = (values: EnvTags[], keptEnvNames?: string[]) =>
    act(async () =>
      root.render(
        <TagsDialog
          secretName="API_KEY"
          values={values}
          onChange={onChange}
          keptEnvNames={keptEnvNames}
        />
      )
    )
  // The dialog renders into the page's body
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
  const open = () => act(async () => container.querySelector('button')!.click())
  const options = () =>
    Array.from(dialog().querySelectorAll<HTMLButtonElement>('[role="checkbox"]'))
  const option = (name: string) => options().find((b) => b.textContent!.startsWith(name))!
  const ticked = (name: string) => option(name).getAttribute('aria-checked')
  const pick = (name: string) => act(async () => option(name).click())
  const press = (text: string) =>
    act(async () =>
      Array.from(dialog().querySelectorAll('button'))
        .find((button) => button.textContent === text)!
        .click()
    )
  // The close button in the dialog's title
  const close = () => act(async () => dialog().querySelector('button')!.click())
  // Each tag listed, with the envs that have it
  const listed = () => Array.from(dialog().querySelectorAll('tr')).map((row) => row.textContent)

  const searchBox = () =>
    dialog().querySelector<HTMLInputElement>('input[aria-label="Search or create a tag"]')!
  const search = (value: string) =>
    act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setValue.call(searchBox(), value)
      searchBox().dispatchEvent(new Event('input', { bubbles: true }))
    })
  const pressEnter = () =>
    act(async () => {
      searchBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
  const createButton = () =>
    Array.from(dialog().querySelectorAll('button')).find((b) => b.textContent === 'Create tag')

  beforeEach(() => {
    onChange.mockClear()
    mockCreateTag.mockClear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('edits them in one checklist where they agree, applied as it closes', async () => {
    await render(
      [
        { env: dev, tags: [pii] },
        { env: staging, tags: [pii] },
      ],
      ['QA']
    )
    await open()
    expect(ticked('pii')).toBe('true')
    expect(ticked('ops')).toBe('false')
    expect(dialog().textContent).toContain('Applies to Development and Staging. QA keeps its own.')

    await pick('ops')
    await close()
    expect(onChange).toHaveBeenCalledWith({ dev: [pii, ops], staging: [pii, ops] })
  })

  it('lists each tag with the envs that have it where they differ, and changes none', async () => {
    await render([
      { env: dev, tags: [pii, ops] },
      { env: staging, tags: [pii] },
    ])
    await open()
    expect(options()).toEqual([])
    expect(listed()).toEqual(['piiEvery environment', 'opsDevelopment'])
    expect(dialog().textContent).toContain(
      "To change one environment's tags, use its value's menu."
    )

    await press('Done')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('names the envs with no tags last', async () => {
    await render([
      { env: dev, tags: [] },
      { env: staging, tags: [ops] },
    ])
    await open()
    expect(listed()).toEqual(['opsStaging', 'No tagsDevelopment'])
  })

  it('sets the same tags for all, starting from those every env has, and saves those it changes', async () => {
    await render([
      { env: dev, tags: [pii, ops] },
      { env: staging, tags: [pii] },
    ])
    await open()
    await press('Set the same tags for all')
    expect(ticked('pii')).toBe('true')
    expect(ticked('ops')).toBe('false')
    expect(dialog().textContent).toContain('Replaces the tags in Development and Staging.')

    await pick('payments')
    await press('Save')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith({ dev: [pii, payments], staging: [pii, payments] })
  })

  it('saves only the envs whose tags changed', async () => {
    await render([
      { env: dev, tags: [pii] },
      { env: staging, tags: [] },
    ])
    await open()
    await press('Set the same tags for all')
    await pick('pii')
    await press('Save')
    expect(onChange).toHaveBeenCalledWith({ staging: [pii] })
  })

  it('changes nothing when setting them all is cancelled or the dialog closed first', async () => {
    await render([
      { env: dev, tags: [pii, ops] },
      { env: staging, tags: [pii] },
    ])
    await open()
    await press('Set the same tags for all')
    await pick('payments')
    await press('Cancel')
    expect(listed()).toEqual(['piiEvery environment', 'opsDevelopment'])

    await press('Set the same tags for all')
    expect(ticked('payments')).toBe('false')
    await pick('payments')
    await close()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('lists the tags picked when it opened first, then the rest', async () => {
    await render([{ env: dev, tags: [payments] }])
    await open()
    expect(options().map((o) => o.textContent)).toEqual(['payments', 'pii', 'ops'])

    // Ticking another leaves the order as it is
    await pick('ops')
    expect(options().map((o) => o.textContent)).toEqual(['payments', 'pii', 'ops'])
  })

  it('narrows the list to a search, and Enter picks the only tag left', async () => {
    await render([{ env: dev, tags: [] }])
    await open()
    await search('P')
    expect(options().map((o) => o.textContent)).toEqual(['pii', 'ops', 'payments'])
    await pressEnter()
    expect(options().every((o) => o.getAttribute('aria-checked') === 'false')).toBe(true)

    await search('pay')
    expect(options().map((o) => o.textContent)).toEqual(['payments'])
    await pressEnter()
    expect(ticked('payments')).toBe('true')
    expect(mockCreateTag).not.toHaveBeenCalled()
  })

  it('makes a tag of a name no tag has, and picks it', async () => {
    await render([{ env: dev, tags: [pii] }])
    await open()
    expect(createButton()).toBeUndefined()

    await search('  needs   review ')
    expect(options()).toEqual([])
    expect(dialog().textContent).toContain('New tagneeds review')
    await press('Create tag')

    expect(mockCreateTag).toHaveBeenCalledWith({
      variables: { orgId: 'org-1', name: 'needs review', color: expect.stringMatching(/^#/) },
      refetchQueries: [{ query: 'GetSecretTags', variables: { orgId: 'org-1' } }],
      awaitRefetchQueries: true,
    })
    expect(searchBox().value).toBe('')

    await close()
    const created = { id: 'new', name: 'needs review', color: expect.stringMatching(/^#/) }
    expect(onChange).toHaveBeenCalledWith({ dev: [pii, created] })
  })

  it('makes the tag on Enter when no tag matches the search', async () => {
    await render([{ env: dev, tags: [] }])
    await open()
    await search('billing')
    await pressEnter()
    expect(mockCreateTag).toHaveBeenCalledTimes(1)
  })

  it('offers no new tag for a name that is taken in another letter case, or cannot be used', async () => {
    await render([{ env: dev, tags: [] }])
    await open()
    await search('PII')
    expect(options().map((o) => o.textContent)).toEqual(['pii'])
    expect(createButton()).toBeUndefined()

    await search('a,b')
    expect(dialog().textContent).toContain("Tag names can't contain a comma.")
    expect(createButton()!.disabled).toBe(true)
    await pressEnter()
    expect(mockCreateTag).not.toHaveBeenCalled()
  })

  it("links to the organisation's tag settings, in a new tab", async () => {
    await render([{ env: dev, tags: [] }])
    await open()
    const link = dialog().querySelector('a')!
    expect(link.textContent).toBe('Manage tags')
    expect(link.getAttribute('href')).toBe('/acme/settings?tab=apps#tags')
    expect(link.getAttribute('target')).toBe('_blank')
  })

  it('opens on the tags as they are now, not as they were when it first rendered', async () => {
    await render([{ env: staging, tags: [] }])
    await render([{ env: staging, tags: [ops] }])
    await open()
    expect(ticked('ops')).toBe('true')
    await press('Done')
    expect(onChange).not.toHaveBeenCalled()
  })
})
