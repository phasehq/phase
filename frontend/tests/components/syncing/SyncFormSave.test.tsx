import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

jest.mock('@/graphql/mutations/syncing/aws/CreateAwsSecretsSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/aws/createAwsParameterStoreSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/azure/createAzureKeyVaultSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/cloudflare/CreateCfPagesSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/cloudflare/CreateCfWorkersSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/coolify/CreateCoolifySync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/gcp/createGcpSecretManagerSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/github/CreateGhActionsSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/github/CreateGhDependabotSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/gitlab/createGitlabCISync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/netlify/createNetlifySync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/nomad/createNomadSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/railway/createRailwayEnvironmentSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/render/createRenderServiceSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/supabase/CreateSupabaseSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/updateSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/vault/createVaultSync.gql', () => 'Document')
jest.mock('@/graphql/mutations/syncing/vercel/createVercelSync.gql', () => 'Document')
jest.mock('@/graphql/queries/secrets/getAppEnvironments.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/aws/getParameterStoreAccess.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/aws/getSecrets.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/azure/getKeyVaultSecrets.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/cloudflare/getPages.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/cloudflare/getWorkers.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/coolify/getApplications.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/gcp/getGcpSecrets.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/getAppSyncStatus.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/getSavedCredential.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/getSyncPathStats.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/github/getEnvironments.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/github/getOrgs.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/github/getRepos.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/gitlab/getEnvironments.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/gitlab/getGroupEnvironmentScopes.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/gitlab/getResources.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/netlify/getSites.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/nomad/testAuth.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/railway/getProjects.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/render/getResources.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/supabase/getProjects.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/vault/testAuth.gql', () => 'Document')
jest.mock('@/graphql/queries/syncing/vercel/getProject.gql', () => 'Document')
jest.mock('@apollo/client', () => ({
  useQuery: (_: unknown, options?: { skip?: boolean }) => ({
    data: options?.skip || mockQueriesLoading ? undefined : mockRemote,
    loading: mockQueriesLoading && !options?.skip,
  }),
  useLazyQuery: () => [mockLazyQuery, { loading: false }],
  useMutation: () => [mockMutate, { loading: false }],
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual('react')
    .createContext({ activeOrganisation: { id: 'org-1', name: 'acme' } }),
}))
jest.mock('@/components/syncing/GCP/GCPScriptTabs', () => ({ GCPScriptBlock: () => null }))
jest.mock('@/components/syncing/ProviderCredentialPicker', () => ({
  ProviderCredentialPicker: ({ setCredential }: any) => (
    <button type="button" onClick={() => setCredential({ id: 'cred-1', name: 'Acme' })}>
      Pick credential
    </button>
  ),
}))
const mockMutate = jest.fn()
let mockQueriesLoading = false
const mockLazyQuery = jest.fn(async (_options?: object) => ({ data: mockRemote }))

// What the services answer, by the queries' field names
const mockApp = { id: 'app-1', name: 'web' }
const mockRemote = {
  appEnvironments: [
    { id: 'env-1', name: 'Development', secretCount: 1, app: mockApp },
    { id: 'env-2', name: 'Production', secretCount: 2, app: mockApp },
  ],
  awsParameterStoreAccess: true,
  awsSecrets: [{ name: 'web/production', arn: 'arn:1' }],
  azureKvSecrets: [{ name: 'web-production' }],
  cloudflarePagesProjects: [{ name: 'site', deploymentId: 'dep-1', environments: [] }],
  cloudflareWorkers: [{ name: 'api', scriptId: 'api' }],
  coolifyApplications: [{ id: 'uuid-1', name: 'web' }],
  gcpSecretManagerSecrets: [{ name: 'web-production' }],
  githubRepos: [{ name: 'web', owner: 'acme', type: 'private' }],
  githubOrgs: [{ name: 'acme', role: 'admin' }],
  githubEnvironments: ['production'],
  gitlabProjects: [{ id: '42', name: 'web', pathWithNamespace: 'acme/web' }],
  gitlabGroups: [{ id: '7', name: 'acme', fullPath: 'acme' }],
  gitlabEnvironments: ['production'],
  netlifySites: [{ id: 'team-1', name: 'Acme', sites: [{ id: 'site-1', name: 'web' }] }],
  testNomadCreds: true,
  testVaultCreds: true,
  railwayProjects: [
    {
      id: 'p-1',
      name: 'web',
      environments: [{ id: 'e-1', name: 'production' }],
      services: [{ id: 's-1', name: 'api' }],
    },
  ],
  renderServices: [{ id: 'srv-1', name: 'api', type: 'web_service' }],
  renderEnvgroups: [{ id: 'evg-1', name: 'shared' }],
  supabaseProjects: [{ id: 'abcd', name: 'web' }],
  vercelProjects: [
    {
      id: 'team-1',
      teamName: 'Acme',
      projects: [
        {
          id: 'prj-1',
          name: 'renamed-since',
          environments: [{ id: 'production', name: 'Production', slug: 'production' }],
        },
      ],
    },
  ],
}

import { EnvironmentSyncType } from '@/apollo/graphql'
import { SyncForm } from '@/components/syncing/SyncForm'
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

type Options = Record<string, unknown>

// [service, its stored options, a change to each one that the form can make]
const CASES: [string, Options, Options][] = [
  [
    'aws_parameter_store',
    { region: 'us-east-1', parameter_path: '/web/production', config_as_string: false },
    {
      region: 'eu-west-1',
      parameter_path: '/web/staging',
      config_as_string: true,
      kms_key_id: 'alias/phase',
    },
  ],
  [
    'aws_secrets_manager',
    { secret_name: 'web/production' },
    { secret_name: 'web/staging', kms_id: 'alias/phase' },
  ],
  [
    'azure_key_vault',
    { vault_uri: 'https://a.vault.azure.net', sync_mode: 'blob', secret_name: 'web-production' },
    { vault_uri: 'https://b.vault.azure.net', sync_mode: 'individual', secret_name: 'other' },
  ],
  [
    'cloudflare_pages',
    { project_name: 'site', deployment_id: 'dep-1', environment: 'production' },
    { project_name: 'other', environment: 'preview' },
  ],
  ['cloudflare_workers', { worker_name: 'api' }, { worker_name: 'other' }],
  [
    'coolify',
    { application_uuid: 'uuid-1', application_name: 'web', sync_preview: true },
    { application_uuid: 'uuid-2', sync_preview: false },
  ],
  [
    'gcp_secret_manager',
    { project_id: 'my-project', location: 'global', sync_mode: 'individual', prefix: 'PROD_' },
    {
      project_id: 'other-project',
      location: 'us-east1',
      sync_mode: 'blob',
      prefix: '',
      kms_key_name: 'projects/p/locations/global/keyRings/r/cryptoKeys/k',
    },
  ],
  [
    'gcp_secret_manager',
    {
      project_id: 'my-project',
      location: 'global',
      sync_mode: 'blob',
      secret_name: 'web-production',
    },
    { secret_name: 'other' },
  ],
  [
    'github_actions',
    { owner: 'acme', repo_name: 'web', environment_name: 'production' },
    { owner: 'other', repo_name: 'api', environment_name: undefined, org_sync: true },
  ],
  [
    'github_actions',
    { org: 'acme', org_sync: true, visibility: 'private' },
    { org: 'other', org_sync: false, visibility: 'all' },
  ],
  ['github_dependabot', { owner: 'acme', repo_name: 'web' }, { owner: 'other', repo_name: 'api' }],
  [
    'github_dependabot',
    { org: 'acme', org_sync: true, visibility: 'all' },
    { org: 'other', org_sync: false, visibility: 'private' },
  ],
  [
    'gitlab_ci',
    {
      resource_path: 'acme/web',
      resource_id: '42',
      is_group: false,
      masked: true,
      protected: false,
      environment_scope: 'production',
    },
    {
      resource_id: '43',
      is_group: true,
      masked: false,
      protected: true,
      environment_scope: 'review/*',
    },
  ],
  [
    'hashicorp_nomad',
    { path: 'web/production', namespace: 'default' },
    { path: 'web/staging', namespace: 'other' },
  ],
  [
    'hashicorp_vault',
    { engine: 'secret/', path: 'web/production' },
    { engine: 'kv/', path: 'web/staging' },
  ],
  [
    'netlify',
    {
      account: { id: 'team-1', name: 'Acme' },
      site: { id: 'site-1', name: 'web' },
      context: 'branch',
      branch: 'staging',
      secret: true,
    },
    { site: { id: 'site-2' }, context: 'production', branch: 'main', secret: false },
  ],
  [
    'railway',
    {
      project: { id: 'p-1', name: 'web' },
      environment: { id: 'e-1', name: 'production' },
      service: { id: 's-1', name: 'api' },
    },
    { project: { id: 'p-2' }, environment: { id: 'e-2' }, service: undefined },
  ],
  [
    'render',
    {
      resource_id: 'srv-1',
      resource_name: 'api',
      resource_type: 'service',
      secret_file_name: '.env',
    },
    { resource_id: 'srv-2', resource_type: 'envgroup', secret_file_name: null },
  ],
  [
    'supabase_edge_functions',
    { project_ref: 'abcd', project_name: 'web' },
    { project_ref: 'efgh' },
  ],
  [
    'vercel',
    {
      team: { id: 'team-1', name: 'Acme' },
      project: { id: 'prj-1', name: 'web' },
      environment: 'production',
      secret_type: 'encrypted',
    },
    { project: { id: 'prj-2' }, environment: 'preview', secret_type: 'plain' },
  ],
  // Older syncs lack what their service has gained since
  ['gitlab_ci', { resource_path: 'acme/web', is_group: false, masked: true, protected: false }, {}],
  ['vercel', { project: { id: 'prj-1', name: 'web' }, environment: 'production' }, {}],
  ['azure_key_vault', { vault_uri: 'https://a.vault.azure.net', sync_mode: 'individual' }, {}],
]

const makeSync = (options: Options, overrides: object = {}) =>
  ({
    id: 'sync-1',
    environment: { id: 'env-2', name: 'Production' },
    path: '/backend',
    authentication: { id: 'cred-1', name: 'Credentials' },
    options: JSON.stringify(options),
    ...overrides,
  }) as unknown as EnvironmentSyncType

describe('Save on an existing sync', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    mockMutate.mockClear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  const render = (service: string, sync?: EnvironmentSyncType) =>
    act(async () =>
      root.render(<SyncForm service={service} appId="app-1" closeModal={() => {}} sync={sync} />)
    )
  const submitButton = () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!
  const canSave = () => {
    expect(submitButton().textContent).toBe('Save')
    return !submitButton().disabled
  }
  const pickEnvironment = async (name: string) => {
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!.click()
    )
    await act(async () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((option) => option.textContent?.startsWith(name))!
        .click()
    )
  }

  it("waits for a new Parameter Store sync's credentials to load, to check their own region", async () => {
    const remote = mockRemote as Record<string, unknown>
    mockLazyQuery.mockClear()
    mockQueriesLoading = true
    try {
      await render('aws_parameter_store')
      await act(async () =>
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'Pick credential')!
          .click()
      )
      expect(submitButton().disabled).toBe(true)

      mockQueriesLoading = false
      remote.providerCredential = {
        id: 'cred-1',
        credentials: JSON.stringify({ region: 'eu-west-1' }),
      }
      await render('aws_parameter_store')
      expect(submitButton().disabled).toBe(false)
      await act(async () => submitButton().click())

      expect(mockLazyQuery.mock.calls.map(([options]) => options)).toEqual([
        { variables: { credentialId: 'cred-1', region: 'eu-west-1' } },
      ])
    } finally {
      mockQueriesLoading = false
      delete remote.providerCredential
    }
  })

  it('covers every service with a form', () => {
    const source = readFileSync(join(__dirname, '../../../components/syncing/SyncForm.tsx'), 'utf8')
    const services = Array.from(source.matchAll(/^ {2}(\w+): Create\w+,$/gm), (match) => match[1])
    expect(services.length).toBeGreaterThan(0)
    expect(new Set(CASES.map(([service]) => service))).toEqual(new Set(services))
  })

  it("asks each service afresh for what a form lists, not the cache's answer", () => {
    const forms = join(__dirname, '../../../components/syncing')
    const sources = readdirSync(forms, { recursive: true, encoding: 'utf8' })
      .filter((file) => /Create\w+Sync\.tsx$/.test(file))
      .map((file) => [file, readFileSync(join(forms, file), 'utf8')])
    expect(sources.length).toBeGreaterThan(10)
    expect(
      sources
        .filter(([, source]) => source.includes('useLazyQuery('))
        .filter(([, source]) => !/FRESH_LOOKUP|fetchPolicy: 'network-only'/.test(source))
        .map(([file]) => file)
    ).toEqual([])
  })

  it.each(CASES)('is off for %s until something differs: %j', async (service, stored, changes) => {
    const sync = makeSync(stored)
    await render(service, sync)
    expect(canSave()).toBe(false)

    await pickEnvironment('Development')
    expect(canSave()).toBe(true)
    await pickEnvironment('Production')
    expect(canSave()).toBe(false)

    // The form keeps its fields, so a different stored value stands in for editing each one
    for (const [option, value] of Object.entries(changes)) {
      await render(service, makeSync({ ...stored, [option]: value }))
      expect([option, canSave()]).toEqual([option, true])
    }
    await render(service, sync)
    expect(canSave()).toBe(false)
  })

  it.each(CASES)(
    'saves a change to %s without asking for agreement again',
    async (service, stored) => {
      await render(service, makeSync(stored))
      expect(container.querySelector('[role="checkbox"]')).toBeNull()

      await pickEnvironment('Development')
      await act(async () => submitButton().click())
      // Its settings stay as stored, so they aren't sent
      expect(
        mockMutate.mock.calls.map(([{ variables }]) => [
          variables.syncId,
          variables.envId,
          variables.options,
        ])
      ).toEqual([['sync-1', 'env-1', undefined]])
    }
  )

  it.each(
    CASES.filter(([service]) =>
      [
        'aws_parameter_store',
        'azure_key_vault',
        'coolify',
        'gcp_secret_manager',
        'netlify',
      ].includes(service)
    ).flatMap(([service, stored, changes]) =>
      Object.entries(changes).map(([option, value]) => [service, option, stored, value] as const)
    )
  )(
    'asks again before saving an edit of %s that changes its %s',
    async (service, option, stored, value) => {
      await render(service, makeSync(stored))
      expect(container.querySelector('[role="checkbox"]')).toBeNull()

      // The form keeps its fields, so a different stored value stands in for editing one
      await render(service, makeSync({ ...stored, [option]: value }))
      expect(container.querySelector('[role="checkbox"]')!.getAttribute('aria-checked')).toBe(
        'false'
      )
      await act(async () => submitButton().click())
      expect(mockMutate).not.toHaveBeenCalled()

      await act(async () => container.querySelector<HTMLElement>('[role="checkbox"]')!.click())
      await act(async () => submitButton().click())
      expect(mockMutate.mock.calls.map(([{ variables }]) => variables.syncId)).toEqual(['sync-1'])
    }
  )

  it("doesn't take production for a Vercel environment the project no longer lists", async () => {
    await render(
      'vercel',
      makeSync({
        team: { id: 'team-1', name: 'Acme' },
        project: { id: 'prj-1', name: 'web' },
        environment: 'staging',
        secret_type: 'encrypted',
      })
    )
    expect(container.textContent).toContain('This project has no environment named staging now')
    const environment = Array.from(container.querySelectorAll<HTMLInputElement>('input')).find(
      (input) => input.closest('div')?.parentElement?.textContent?.startsWith('Project environment')
    )
    expect(environment?.value).toBe('')

    // Another change can't be saved until an environment is chosen
    await pickEnvironment('Development')
    await act(async () => submitButton().click())
    expect(mockMutate).not.toHaveBeenCalled()
  })

  // [service, what its first step needs besides credentials]
  it.each([
    ['aws_parameter_store', ''],
    ['azure_key_vault', 'https://a.vault.azure.net'],
    ['coolify', ''],
    ['gcp_secret_manager', 'my-project'],
    ['netlify', ''],
  ])('asks what %s will change to be agreed to when creating it', async (service, needs) => {
    await render(service)
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Pick credential')!
        .click()
    )
    if (needs)
      await act(async () => {
        const input = container.querySelector<HTMLInputElement>('input[required]')!
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          needs
        )
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    await act(async () => submitButton().click())
    expect(submitButton().textContent).toBe('Create')
    expect(container.querySelector('[role="checkbox"]')!.getAttribute('aria-checked')).toBe('false')
  })

  it('is on for a different folder or credentials, and off once they are saved', async () => {
    const stored = { worker_name: 'api' }
    await render('cloudflare_workers', makeSync(stored))
    await render('cloudflare_workers', makeSync(stored, { path: '/frontend' }))
    expect(canSave()).toBe(true)
    await render('cloudflare_workers', makeSync(stored, { authentication: { id: 'cred-2' } }))
    expect(canSave()).toBe(true)
    await render('cloudflare_workers', makeSync(stored, { path: '/backend/' }))
    expect(canSave()).toBe(false)
  })

  it('leaves the button that creates a sync on', async () => {
    await render('cloudflare_workers')
    expect(submitButton().textContent).toBe('Next')
    expect(submitButton().disabled).toBe(false)
  })
})
