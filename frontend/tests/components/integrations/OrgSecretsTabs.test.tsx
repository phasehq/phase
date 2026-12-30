import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

let mockData: Record<string, unknown> | undefined
let mockRevalidating = false
let mockPermissions: string[] = []
const mockLeases = jest.fn()
const mockManage = jest.fn()

jest.mock('@/graphql/queries/getApps.gql', () => ({ GetApps: 'GetApps' }))
jest.mock('@/graphql/queries/secrets/dynamic/getDynamicSecrets.gql', () => ({
  GetDynamicSecrets: 'GetDynamicSecrets',
}))
jest.mock('@/graphql/queries/secrets/rotation/getOrgRotatingSecrets.gql', () => ({
  GetOrganisationRotatingSecrets: 'GetOrganisationRotatingSecrets',
}))
jest.mock('@apollo/client', () => ({
  useQuery: (document: string, options: { skip?: boolean }) => {
    if (options.skip) return { data: undefined, loading: false }
    if (document === 'GetApps') return { data: { apps: [] }, loading: false }
    return { data: mockData, loading: mockData === undefined || mockRevalidating }
  },
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest.requireActual('react').createContext({
    activeOrganisation: { id: 'org-1', name: 'acme', role: { permissions: '{}' } },
  }),
}))
jest.mock('@/utils/access/permissions', () => ({
  userHasPermission: (_: unknown, resource: string) => mockPermissions.includes(resource),
}))
jest.mock('@/components/apps/AppsView', () => ({ AppsView: () => <div>Apps to choose from</div> }))
jest.mock('@/components/syncing/ProviderIcon', () => ({ ProviderIcon: () => null }))
// The dialogs themselves, which fetch their own data
jest.mock('@/ee/components/secrets/dynamic/ManageLeasesDialog', () => ({
  ManageLeasesDialog: jest.requireActual('react').forwardRef(function ManageLeasesDialog(
    { secret, location }: any,
    ref: any
  ) {
    jest
      .requireActual('react')
      .useImperativeHandle(ref, () => ({ openModal: () => mockLeases(secret.name) }))
    return <div data-location>{location}</div>
  }),
}))
jest.mock('@/ee/components/secrets/rotation/ManageRotatingSecretDialog', () => ({
  ManageRotatingSecretDialog: jest
    .requireActual('react')
    .forwardRef(function ManageRotatingSecretDialog(props: any, ref: any) {
      jest.requireActual('react').useImperativeHandle(ref, () => ({
        openModal: () => mockManage(props.rotatingSecret.name, props.refetchQueries),
      }))
      return null
    }),
}))

import DynamicSecrets from '@/app/[team]/integrations/dynamic-secrets/page'
import RotatingSecrets from '@/app/[team]/integrations/rotating-secrets/page'
import { groupByApp } from '@/components/integrations/OrgSecrets'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const NOW = new Date('2026-06-01T12:00:00Z')

const secret = (name: string, app: string, env: string, index: number, more: object = {}) => ({
  id: name,
  name,
  description: '',
  path: '/',
  provider: 'aws',
  authentication: { id: 'cred-1', name: 'Acme AWS' },
  environment: { id: `${app}-${env}`, name: env, index, app: { id: app, name: app } },
  ...more,
})

describe('dynamic and rotating secrets tabs', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    jest.clearAllMocks()
    jest.useFakeTimers().setSystemTime(NOW)
    mockPermissions = ['Secrets', 'RotatingSecrets', 'Apps']
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.useRealTimers()
  })

  const render = (page: React.ReactElement) => act(async () => root.render(page))
  const texts = (selector: string) =>
    Array.from(container.querySelectorAll(selector), (element) => element.textContent)
  const row = (name: string) =>
    Array.from(container.querySelectorAll('li')).find((li) => li.textContent?.startsWith(name))!

  it('groups by app, by name, in the order of its environments', () => {
    const groups = groupByApp([
      secret('a', 'web', 'Production', 2),
      secret('b', 'api', 'Staging', 1),
      secret('c', 'web', 'Development', 0),
      secret('d', 'web', 'Production', 2),
    ] as never)
    expect(groups.map(({ app, secrets }) => [app.name, secrets.map(({ id }) => id)])).toEqual([
      ['api', ['b']],
      ['web', ['c', 'a', 'd']],
    ])
  })

  it('keeps saying there are none while a list known to be empty is read again', async () => {
    mockData = { dynamicSecrets: [] }
    mockRevalidating = true
    try {
      await render(<DynamicSecrets />)
    } finally {
      mockRevalidating = false
    }

    expect(container.textContent).toContain('No dynamic secrets')
    expect(container.textContent).not.toContain('0 dynamic secrets')
  })

  it("keeps an environment's in one order, wherever the server has them", () => {
    const secrets = [
      secret('b', 'web', 'Production', 2, { name: 'deployer' }),
      secret('a', 'web', 'Production', 2, { name: 'deployer' }),
      secret('c', 'web', 'Production', 2, { name: 'auditor' }),
    ]
    const ids = (some: typeof secrets) =>
      groupByApp(some as never).flatMap((group) => group.secrets.map(({ id }) => id))
    expect(ids(secrets)).toEqual(['c', 'a', 'b'])
    expect(ids([...secrets].reverse())).toEqual(['c', 'a', 'b'])
  })

  it('lists dynamic secrets, each opening its leases with a link to it in its app', async () => {
    const ttls = { defaultTtlSeconds: 3600, maxTtlSeconds: 86400 }
    mockData = {
      dynamicSecrets: [
        secret('s3-reader', 'web', 'Production', 2, { ...ttls, path: '/backend' }),
        secret('deployer', 'api', 'Staging', 1, { ...ttls, authentication: null }),
      ],
    }
    await render(<DynamicSecrets />)

    expect(container.textContent).toContain('2 dynamic secrets across 2 apps')
    expect(texts('h3')).toEqual(['api', 'web'])
    expect(row('s3-reader').textContent).toContain('Production/backendAcme AWSTTL 1 hourMax 1 day')
    expect(row('deployer').textContent).toContain('No credentials')
    const open = () => act(async () => row('s3-reader').querySelector('button')!.click())
    await open()
    const location = container.querySelector('[data-location]')!
    expect(location.textContent).toBe('webProduction/backendView in app')
    expect(location.querySelector('a')!.getAttribute('href')).toBe(
      '/acme/apps/web/backend?envs=web-Production&secret=s3-reader'
    )
    await open()
    expect(mockLeases.mock.calls).toEqual([['s3-reader'], ['s3-reader']])
  })

  it('lists rotating secrets with how each is doing, and manages them', async () => {
    const day = { rotationIntervalSeconds: 2592000, health: 'HEALTHY', isActive: true }
    mockData = {
      rotatingSecrets: [
        secret('openai', 'web', 'Production', 2, {
          ...day,
          nextRotationAt: '2026-06-04T12:00:00Z',
        }),
        // Failing stops a rotation too, which isn't the same as pausing it
        secret('litellm', 'web', 'Production', 2, { ...day, health: 'FAILED', isActive: false }),
        secret('old', 'web', 'Development', 0, { ...day, isActive: false }),
      ],
    }
    await render(<RotatingSecrets />)

    expect(container.textContent).toContain('3 rotating secrets across 1 app · 1 failed · 1 paused')
    expect(row('openai').textContent).toContain('Rotates in 3 daysEvery 30 days')
    expect(row('litellm').textContent).toContain('Rotation failed')
    expect(row('litellm').textContent).not.toContain('paused')
    expect(row('old').textContent).toContain('Rotation paused')

    await act(async () => row('litellm').querySelector('button')!.click())
    // So a change made in the dialog shows in this list
    expect(mockManage).toHaveBeenCalledWith(
      'litellm',
      expect.arrayContaining(['GetOrganisationRotatingSecrets'])
    )
  })

  it.each([
    ['dynamic', <DynamicSecrets key="d" />, 'Secrets', { dynamicSecrets: [] }],
    ['rotating', <RotatingSecrets key="r" />, 'RotatingSecrets', { rotatingSecrets: [] }],
  ])('says so when there are no %s secrets, or no access', async (kind, page, resource, none) => {
    mockData = undefined
    await render(page)
    expect(container.textContent).not.toContain(`No ${kind} secrets`)

    mockData = none
    await act(async () => root.render(<div key="loaded">{page}</div>))
    expect(container.textContent).toContain(`No ${kind} secrets`)
    expect(container.textContent).toContain('Apps to choose from')

    mockPermissions = mockPermissions.filter((permission) => permission !== resource)
    await act(async () => root.render(<div key="denied">{page}</div>))
    expect(container.textContent).toContain('Access restricted')
  })
})
