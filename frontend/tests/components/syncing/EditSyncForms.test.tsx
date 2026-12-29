import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

const mockCreate = jest.fn()
const mockUpdate = jest.fn()
const mockCheck = jest.fn()

jest.mock('@/graphql/queries/secrets/getAppEnvironments.gql', () => 'GetAppEnvironments')
jest.mock('@/graphql/queries/syncing/getAppSyncStatus.gql', () => 'GetAppSyncStatus')
jest.mock('@/graphql/queries/syncing/getSyncPathStats.gql', () => 'GetSyncPathStats')
jest.mock('@/graphql/queries/syncing/getSavedCredential.gql', () => 'GetSavedCredential')
jest.mock('@/graphql/queries/syncing/aws/getParameterStoreAccess.gql', () => 'GetAccess')
jest.mock('@/graphql/queries/syncing/netlify/getSites.gql', () => 'GetNetlifySites')
jest.mock('@/graphql/queries/syncing/github/getRepos.gql', () => 'GetGithubRepos')
jest.mock('@/graphql/queries/syncing/github/getOrgs.gql', () => 'GetGithubOrgs')
jest.mock('@/graphql/queries/syncing/github/getEnvironments.gql', () => 'GetGithubEnvironments')
jest.mock('@/graphql/mutations/syncing/github/CreateGhActionsSync.gql', () => 'CreateSync')
jest.mock('@/graphql/mutations/syncing/updateSync.gql', () => 'UpdateSyncSettings')
jest.mock('@/graphql/mutations/syncing/aws/createAwsParameterStoreSync.gql', () => 'CreateSync')
jest.mock('@/graphql/mutations/syncing/netlify/createNetlifySync.gql', () => 'CreateSync')
jest.mock('@apollo/client', () => ({
  useQuery: (document: string, options?: { skip?: boolean; variables?: any }) => {
    if (document === 'GetAppEnvironments')
      return {
        data: { appEnvironments: [{ id: 'env-1', name: 'Production', app: { name: 'web' } }] },
      }
    if (document === 'GetSavedCredential' && !options?.skip)
      return {
        data: {
          providerCredential: {
            id: options?.variables.credentialId,
            credentials: JSON.stringify({ region: 'eu-west-1' }),
          },
        },
      }
    return { data: undefined }
  },
  useLazyQuery: () => [mockCheck, { loading: false }],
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
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('@/components/syncing/ProviderCredentialPicker', () => ({
  ProviderCredentialPicker: ({ setCredential }: any) => (
    <button type="button" onClick={() => setCredential({ id: 'cred-new', name: 'New' })}>
      Pick credential
    </button>
  ),
}))
jest.mock('@/components/syncing/GCP/GCPScriptTabs', () => ({ GCPScriptBlock: () => null }))

import { toast } from 'react-toastify'
import { EnvironmentSyncType } from '@/apollo/graphql'
import { CreateAWSParameterStoreSync } from '@/components/syncing/AWS/CreateAWSParameterStoreSync'
import { CreateGhActionsSync } from '@/components/syncing/GitHub/CreateGhActionsSync'
import { CreateNetlifySync } from '@/components/syncing/Netlify/CreateNetlifySync'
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

const existingSync = (options: object) =>
  ({
    id: 'sync-1',
    environment: { id: 'env-1', name: 'Production' },
    path: '/',
    authentication: { id: 'cred-old', name: 'Old' },
    options: JSON.stringify(options),
  }) as unknown as EnvironmentSyncType

describe('sync forms', () => {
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

  const render = (form: React.ReactElement) => act(async () => root.render(form))

  const field = (label: string) => {
    const element = Array.from(container.querySelectorAll('label')).find((l) =>
      l.textContent?.startsWith(label)
    )
    return element ? (document.getElementById(element.htmlFor) as HTMLInputElement) : null
  }

  const pickCredential = () =>
    act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Pick credential')!
        .click()
    )

  const type = (input: HTMLInputElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

  const submit = () =>
    act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click())

  describe('AWS Parameter Store', () => {
    beforeEach(() => mockCheck.mockResolvedValue({ error: { message: 'Denied' } }))

    it("starts a new sync at the chosen credential's region", async () => {
      await render(<CreateAWSParameterStoreSync appId="app-1" closeModal={() => {}} />)
      expect(field('Region')!.value).toBe('us-east-1')

      await pickCredential()

      expect(field('Region')!.value).toBe('eu-west-1')
    })

    it('keeps the region of an existing sync when its credential changes', async () => {
      const sync = existingSync({ region: 'ap-south-1', parameter_path: '/web/production' })
      await render(<CreateAWSParameterStoreSync appId="app-1" closeModal={() => {}} sync={sync} />)
      expect(mockCheck).toHaveBeenCalledWith({
        variables: { credentialId: 'cred-old', region: 'ap-south-1' },
      })

      await pickCredential()

      expect(field('Region')!.value).toBe('ap-south-1')
    })
  })

  describe('Netlify', () => {
    const teams = [
      { id: 'team-1', name: 'Personal', slug: 'me', sites: [{ id: 'site-1', name: 'blog' }] },
      { id: 'team-2', name: 'Acme', slug: 'acme', sites: [{ id: 'site-2', name: 'shop' }] },
    ]
    const stored = {
      account: { id: 'team-2', name: 'Acme' },
      site: { id: 'site-2', name: 'shop' },
      context: 'branch',
      branch: 'staging',
      secret: true,
    }

    it('opens an existing sync on its own settings, agreed to when it was set up', async () => {
      mockCheck.mockResolvedValue({ data: { netlifySites: teams } })
      await render(
        <CreateNetlifySync appId="app-1" closeModal={() => {}} sync={existingSync(stored)} />
      )
      expect(field('Team')!.value).toBe('Acme')
      expect(field('Site')!.value).toBe('shop')
      expect(field('Branch')!.value).toBe('staging')
      expect(container.querySelector('[role="checkbox"]')).toBeNull()
    })

    it('saves an edit that sends a sync elsewhere only once that is agreed to', async () => {
      mockCheck.mockResolvedValue({ data: { netlifySites: teams } })
      await render(
        <CreateNetlifySync appId="app-1" closeModal={() => {}} sync={existingSync(stored)} />
      )

      // Another branch's values, which the sync will write over
      await type(field('Branch')!, 'release/*')
      await submit()
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('confirm'))
      expect(mockUpdate).not.toHaveBeenCalled()

      await act(async () => container.querySelector<HTMLElement>('[role="checkbox"]')!.click())
      await submit()
      expect(mockUpdate.mock.calls[0][0].variables).toMatchObject({
        syncId: 'sync-1',
        options: { siteId: 'site-2', context: 'branch', branch: 'release/*', secret: true },
      })
    })

    it('creates a sync only once what it will change is agreed to', async () => {
      mockCheck.mockResolvedValue({ data: { netlifySites: [teams[0]] } })
      await render(<CreateNetlifySync appId="app-1" closeModal={() => {}} />)
      await pickCredential()
      await submit()
      await type(field('Site')!, 'blog')
      // A combobox's options are chosen on mouse down
      await act(async () =>
        document
          .querySelector('[role="option"]')!
          .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      )

      await submit()
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('confirm'))
      expect(mockCreate).not.toHaveBeenCalled()

      await act(async () => container.querySelector<HTMLElement>('[role="checkbox"]')!.click())
      await submit()
      expect(mockCreate.mock.calls[0][0].variables).toMatchObject({ siteId: 'site-1' })
    })

    it("asks for a site when the credentials can't see the sync's own", async () => {
      mockCheck.mockResolvedValue({ data: { netlifySites: [teams[0]] } })
      await render(
        <CreateNetlifySync appId="app-1" closeModal={() => {}} sync={existingSync(stored)} />
      )

      expect(field('Team')).toBeNull()
      expect(field('Site')!.value).toBe('')
    })
  })

  describe('GitHub Actions', () => {
    const stored = { owner: 'acme', repo_name: 'web', environment_name: 'production' }
    const sync = existingSync(stored)

    // What GitHub answers when asked for the repo's environments
    const answerEnvironments = (answer: object) =>
      mockCheck.mockImplementation(async ({ variables }: { variables: { repoName?: string } }) =>
        variables.repoName
          ? answer
          : {
              data: {
                githubRepos: [{ name: 'web', owner: 'acme', type: 'private' }],
                githubOrgs: [],
              },
            }
      )
    // The form keeps its fields, so another stored folder stands in for editing it
    const editFolder = () =>
      render(
        <CreateGhActionsSync
          appId="app-1"
          closeModal={() => {}}
          sync={{ ...sync, path: '/backend' }}
        />
      )

    it("keeps a sync's environment when GitHub's list of them can't be read", async () => {
      answerEnvironments({ error: { message: 'API rate limit exceeded' } })
      await render(<CreateGhActionsSync appId="app-1" closeModal={() => {}} sync={sync} />)
      expect(container.textContent).not.toContain('has no environment named')

      await editFolder()
      await submit()
      // Its settings, the environment among them, stay as stored
      expect(mockUpdate.mock.calls[0][0].variables).toMatchObject({
        syncId: 'sync-1',
        options: undefined,
      })
    })

    it('asks for another environment once the repo no longer lists it', async () => {
      answerEnvironments({ data: { githubEnvironments: ['staging'] } })
      await render(<CreateGhActionsSync appId="app-1" closeModal={() => {}} sync={sync} />)
      expect(container.textContent).toContain('This repo has no environment named production now')

      await editFolder()
      await submit()
      expect(mockUpdate).not.toHaveBeenCalled()
    })
  })
})
