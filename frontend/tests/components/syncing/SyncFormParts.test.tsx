import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

const mockCreate = jest.fn()
const mockUpdate = jest.fn()
const mockToastSuccess = jest.fn()
const mockToastError = jest.fn()

jest.mock('@/graphql/queries/secrets/getAppEnvironments.gql', () => 'GetAppEnvironments', {
  virtual: true,
})
jest.mock('@/graphql/queries/syncing/getAppSyncStatus.gql', () => 'GetAppSyncStatus', {
  virtual: true,
})
jest.mock('@/graphql/mutations/syncing/updateSync.gql', () => 'UpdateSyncSettings', {
  virtual: true,
})
jest.mock('@/graphql/queries/syncing/getSyncPathStats.gql', () => 'GetSyncPathStats', {
  virtual: true,
})
jest.mock('@apollo/client', () => ({
  useQuery: () => ({
    data: {
      appEnvironments: [
        { id: 'env-1', name: 'Development', secretCount: 1 },
        { id: 'env-2', name: 'Production', secretCount: 38 },
      ],
    },
  }),
  useMutation: (document: string) => [
    document === 'UpdateSyncSettings' ? mockUpdate : mockCreate,
    { loading: false },
  ],
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual('react')
    .createContext({ activeOrganisation: { id: 'org-1', name: 'acme' } }),
}))
jest.mock('react-toastify', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}))

import { EnvironmentSyncType } from '@/apollo/graphql'
import {
  SyncCombobox,
  SyncDestinationBar,
  SyncFormFooter,
  SyncPills,
  SyncSourceFields,
  SyncTextField,
} from '@/components/syncing/SyncFormParts'
import {
  SyncSettings,
  SyncVariables,
  storedOptions,
  useSaveSync,
  useSyncSource,
} from '@/components/syncing/useSyncForm'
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
if (!('role' in Element.prototype))
  Object.defineProperty(Element.prototype, 'role', {
    get(this: Element) {
      return this.getAttribute('role')
    },
  })

const sync = {
  id: 'sync-1',
  environment: { id: 'env-1', name: 'Development' },
  path: '/backend',
  authentication: { id: 'cred-1', name: 'Vercel' },
  options: JSON.stringify({ project: { id: 'prj_1', name: 'web' }, environment: 'production' }),
} as unknown as EnvironmentSyncType

const variables: SyncVariables = {
  envId: 'env-1',
  path: '/backend',
  credentialId: 'cred-1',
  projectId: 'prj_2',
  environment: 'preview',
}

// Each as [in the form, stored]
const changedSettings: SyncSettings = [
  ['prj_2', 'prj_1'],
  ['preview', 'production'],
]
const sameSettings: SyncSettings = [
  ['prj_1', 'prj_1'],
  ['production', 'production'],
]

describe('sync form parts', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    jest.clearAllMocks()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  const renderSave = async (props: { sync?: EnvironmentSyncType; closeModal: () => void }) => {
    let save: (vars: SyncVariables, settings: SyncSettings) => Promise<boolean> = async () => false
    const Harness = () => {
      save = useSaveSync({
        appId: 'app-1',
        createMutation: 'CreateSync' as never,
        ...props,
      }).save
      return null
    }
    await act(async () => root.render(<Harness />))
    return (vars: SyncVariables, settings: SyncSettings = changedSettings) => save(vars, settings)
  }

  describe('useSaveSync', () => {
    it('creates the sync with every variable, then closes the dialog', async () => {
      const closeModal = jest.fn()
      const save = await renderSave({ closeModal })

      await expect(save(variables)).resolves.toBe(true)

      expect(mockCreate).toHaveBeenCalledWith({
        variables,
        refetchQueries: [{ query: 'GetAppSyncStatus', variables: { appId: 'app-1' } }],
      })
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockToastSuccess).toHaveBeenCalledWith('Created new Sync!')
      expect(closeModal).toHaveBeenCalled()
    })

    it('sends an edit as options, leaving out an unchanged source and credentials', async () => {
      const closeModal = jest.fn()
      const save = await renderSave({ sync, closeModal })

      await expect(save(variables)).resolves.toBe(true)

      expect(mockUpdate).toHaveBeenCalledWith({
        variables: {
          syncId: 'sync-1',
          envId: undefined,
          path: undefined,
          credentialId: undefined,
          options: { projectId: 'prj_2', environment: 'preview' },
        },
        refetchQueries: [{ query: 'GetAppSyncStatus', variables: { appId: 'app-1' } }],
      })
      expect(mockCreate).not.toHaveBeenCalled()
      expect(mockToastSuccess).toHaveBeenCalledWith('Saved sync settings')
      // The settings stay open, with the sync's status above them
      expect(closeModal).not.toHaveBeenCalled()
    })

    it('sends the source and credentials when they change', async () => {
      const save = await renderSave({ sync, closeModal: jest.fn() })

      await save({ ...variables, envId: 'env-2', path: '/', credentialId: 'cred-2' })

      expect(mockUpdate.mock.calls[0][0].variables).toMatchObject({
        envId: 'env-2',
        path: '/',
        credentialId: 'cred-2',
      })
    })

    it('leaves out the options when no setting changed, so they stay as stored', async () => {
      const save = await renderSave({ sync, closeModal: jest.fn() })

      await save({ ...variables, path: '/', credentialId: 'cred-2' }, sameSettings)

      expect(mockUpdate.mock.calls[0][0].variables).toEqual({
        syncId: 'sync-1',
        envId: undefined,
        path: '/',
        credentialId: 'cred-2',
        options: undefined,
      })
    })

    it('shows the error and keeps the dialog open when saving fails', async () => {
      mockCreate.mockRejectedValueOnce(new Error('A sync already exists for this project'))
      const closeModal = jest.fn()
      const save = await renderSave({ closeModal })

      await expect(save(variables)).resolves.toBe(false)

      expect(mockToastError).toHaveBeenCalledWith('A sync already exists for this project')
      expect(closeModal).not.toHaveBeenCalled()
    })
  })

  describe('useSyncSource', () => {
    const renderSource = async (sync?: EnvironmentSyncType) => {
      let source: ReturnType<typeof useSyncSource> | null = null
      const Harness = () => {
        source = useSyncSource('app-1', sync)
        return null
      }
      await act(async () => root.render(<Harness />))
      return source!
    }

    it("starts a new sync on the app's first environment and its root", async () => {
      const source = await renderSource()
      expect(source.env?.id).toBe('env-1')
      expect(source.path).toBe('/')
    })

    it("starts from the sync's own environment and folder", async () => {
      const source = await renderSource({
        ...sync,
        environment: { id: 'env-2' },
      } as unknown as EnvironmentSyncType)
      expect(source.env?.id).toBe('env-2')
      expect(source.path).toBe('/backend')
    })

    it("keeps the sync's environment when the app's list leaves it out", async () => {
      const source = await renderSource({
        ...sync,
        environment: { id: 'env-9', name: 'Restricted' },
      } as unknown as EnvironmentSyncType)
      expect(source.env).toEqual({ id: 'env-9', name: 'Restricted' })
    })
  })

  it('reads the options a sync was set up with', () => {
    expect(storedOptions(sync)).toEqual({
      project: { id: 'prj_1', name: 'web' },
      environment: 'production',
    })
    expect(storedOptions()).toEqual({})
  })

  describe('SyncCombobox', () => {
    type Project = { id: string; name: string }
    const projects: Project[] = [
      { id: 'prj_1', name: 'web' },
      { id: 'prj_2', name: 'docs' },
    ]

    it('shows a choice made from a fetched list that is fetched again', async () => {
      // Equal to the second project, but not the same object
      const chosen = { id: 'prj_2', name: 'docs' }
      await act(async () =>
        root.render(
          <SyncCombobox<Project>
            label="Project"
            items={projects}
            value={chosen}
            onChange={() => {}}
            itemKey={(project) => project.id}
            itemLabel={(project) => project.name}
          />
        )
      )

      const input = container.querySelector('input') as HTMLInputElement
      expect(input.value).toBe('docs')

      await act(async () => {
        ;(container.querySelector('button') as HTMLButtonElement).click()
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      const selected = Array.from(document.querySelectorAll('[role="option"]')).filter(
        (option) => option.getAttribute('aria-selected') === 'true'
      )
      expect(selected.map((option) => option.textContent)).toEqual(['docs'])
    })

    it('finds an item by what it is named for the search, as well as by its label', async () => {
      await act(async () =>
        root.render(
          <SyncCombobox<Project>
            label="Project"
            items={projects}
            value={null}
            onChange={() => {}}
            itemKey={(project) => project.id}
            itemLabel={(project) => project.id}
            itemSearch={(project) => project.name}
          />
        )
      )
      const input = container.querySelector('input') as HTMLInputElement
      const options = async (typed: string) => {
        await act(async () => {
          input.focus()
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
            input,
            typed
          )
          input.dispatchEvent(new Event('input', { bubbles: true }))
          await new Promise((resolve) => setTimeout(resolve, 20))
        })
        return Array.from(document.querySelectorAll('[role="option"]'), (o) => o.textContent)
      }

      expect(await options('Docs ')).toEqual(['prj_2'])
      expect(await options('prj_1')).toEqual(['prj_1'])
      expect(await options('nothing')).toEqual([])
    })

    it('reports another choice, but not the same one picked again', async () => {
      const onChange = jest.fn()
      await act(async () =>
        root.render(
          <SyncCombobox<Project>
            label="Project"
            items={projects}
            value={{ id: 'prj_2', name: 'docs' }}
            onChange={onChange}
            itemKey={(project) => project.id}
            itemLabel={(project) => project.name}
          />
        )
      )
      const pick = async (name: string) => {
        await act(async () => {
          ;(container.querySelector('button') as HTMLButtonElement).click()
          await new Promise((resolve) => setTimeout(resolve, 20))
        })
        const option = Array.from(document.querySelectorAll('[role="option"]')).find(
          (element) => element.textContent === name
        ) as HTMLElement
        await act(async () => {
          option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
          option.click()
          await new Promise((resolve) => setTimeout(resolve, 20))
        })
      }

      await pick('docs')
      expect(onChange).not.toHaveBeenCalled()

      await pick('web')
      expect(onChange).toHaveBeenCalledWith(projects[0])
    })
  })

  describe('SyncTextField', () => {
    const renderField = (props: Partial<React.ComponentProps<typeof SyncTextField>> = {}) =>
      act(async () =>
        root.render(
          <SyncTextField label="Secret path" value="app/dev" onChange={() => {}} {...props} />
        )
      )
    const input = () => container.querySelector('input') as HTMLInputElement
    const description = () =>
      document.getElementById(input().getAttribute('aria-describedby') ?? '')?.textContent

    it('labels the field and passes on what is typed', async () => {
      const onChange = jest.fn()
      await renderField({ onChange, required: true })

      const label = container.querySelector('label') as HTMLLabelElement
      expect(label.textContent).toBe('Secret path *')
      expect(label.htmlFor).toBe(input().id)
      expect(input().required).toBe(true)

      // React tracks the value it set, so type through the native setter
      await act(async () => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setValue.call(input(), 'app/prod')
        input().dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(onChange).toHaveBeenCalledWith('app/prod')
    })

    it('shows an error in place of the hint', async () => {
      await renderField({ hint: 'Where the secrets go' })
      expect(description()).toBe('Where the secrets go')
      expect(input().getAttribute('aria-invalid')).toBeNull()

      await renderField({ hint: 'Where the secrets go', error: 'Not a valid path' })
      expect(description()).toBe('Not a valid path')
      expect(input().getAttribute('aria-invalid')).toBe('true')
    })
  })

  describe('SyncSourceFields', () => {
    it('picks an environment from a list that counts the secrets in each', async () => {
      const Source = () => {
        const source = useSyncSource('app-1')
        return <SyncSourceFields appId="app-1" source={source} />
      }
      await act(async () => root.render(<Source />))
      const select = () =>
        container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!
      expect(select().textContent).toBe('Development')

      await act(async () => select().click())
      const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
      expect(options.map((option) => option.textContent)).toEqual([
        'Development1 secret',
        'Production38 secrets',
      ])

      await act(async () => options[1].click())
      expect(select().textContent).toBe('Production')
    })
  })

  describe('SyncDestinationBar', () => {
    it("shows where the credentials were checked, and changing it doesn't submit the form", async () => {
      const onChange = jest.fn()
      const onSubmit = jest.fn((event: React.FormEvent) => event.preventDefault())
      await act(async () =>
        root.render(
          <form onSubmit={onSubmit}>
            <SyncDestinationBar
              fields={[
                { label: 'Project', value: 'my-project' },
                { label: 'Location', value: 'global' },
              ]}
              onChange={onChange}
            />
          </form>
        )
      )
      expect(container.textContent).toBe('Projectmy-projectLocationglobalChange')

      await act(async () => (container.querySelector('button') as HTMLButtonElement).click())
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onSubmit).not.toHaveBeenCalled()
    })
  })

  it('keeps the pill chosen when the label is clicked', async () => {
    const onChange = jest.fn()
    await act(async () =>
      root.render(
        <SyncPills
          label="Secret type"
          value="encrypted"
          onChange={onChange}
          options={[
            { value: 'plain', label: 'Plain text' },
            { value: 'encrypted', label: 'Encrypted' },
          ]}
        />
      )
    )
    const label = container.querySelector<HTMLElement>('[id^="headlessui-label"]')!
    expect(label.textContent).toBe('Secret type')
    await act(async () => label.click())
    expect(onChange).not.toHaveBeenCalled()

    const group = container.querySelector('[role="radiogroup"]')!
    expect(group.getAttribute('aria-labelledby')).toBe(label.id)
    const pills = Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]'))
    expect(new Set(pills.map(({ id }) => id)).size).toBe(2)
    await act(async () => pills[0].click())
    expect(onChange).toHaveBeenCalledWith('plain')
  })

  describe('SyncFormFooter', () => {
    const buttonText = () =>
      (container.querySelector('button[type="submit"]') as HTMLElement).textContent

    it('moves on from the credentials, then creates or saves', async () => {
      await act(async () =>
        root.render(
          <SyncFormFooter onSettings={false} editing={false} unchanged={false} loading={false} />
        )
      )
      expect(buttonText()).toBe('Next')

      await act(async () =>
        root.render(
          <SyncFormFooter onSettings={true} editing={false} unchanged={false} loading={false} />
        )
      )
      expect(buttonText()).toBe('Create')

      await act(async () =>
        root.render(
          <SyncFormFooter onSettings={true} editing={true} unchanged={false} loading={false} />
        )
      )
      expect(buttonText()).toBe('Save')
    })
  })
})
