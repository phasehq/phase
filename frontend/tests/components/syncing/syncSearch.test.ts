import { ApiEnvironmentSyncStatusChoices as Status, EnvironmentSyncType } from '@/apollo/graphql'

// Its links and icons aren't needed to search
jest.mock('@/components/syncing/ProviderIcon', () => ({ ProviderIcon: () => null }))

import {
  EMPTY_SYNC_FILTER,
  parseSyncSearch,
  searchableSync,
  syncFacetOptions,
  SyncFilter,
  syncMatches,
} from '@/components/syncing/syncSearch'

const env = (name: string, app: string, index: number) => ({
  id: `${app}-${name}`,
  name,
  index,
  app: { id: app, name: app },
})
const vercel = { id: 'vercel', name: 'Vercel' }
const github = { id: 'github_actions', name: 'GitHub Actions' }

const syncs = [
  {
    id: 'storefront-prod',
    serviceInfo: vercel,
    options: JSON.stringify({ project: { name: 'shop-web' }, environment: 'production' }),
    environment: env('Production', 'storefront', 2),
    path: '/',
    status: Status.Completed,
    isActive: true,
    authentication: { name: 'Vercel (Acme)' },
  },
  {
    id: 'storefront-dev',
    serviceInfo: github,
    options: JSON.stringify({ owner: 'acme', repo_name: 'storefront' }),
    environment: env('Development', 'storefront', 0),
    path: '/backend',
    status: Status.Failed,
    isActive: true,
    authentication: { name: 'GitHub bot' },
  },
  {
    id: 'billing-prod',
    serviceInfo: github,
    options: JSON.stringify({ owner: 'acme', repo_name: 'billing' }),
    environment: env('Production', 'billing', 2),
    path: '/backend/jobs',
    status: Status.Failed,
    isActive: false,
    authentication: null,
  },
  {
    id: 'billing-us',
    serviceInfo: vercel,
    options: JSON.stringify({ project: { name: 'billing' }, environment: 'preview' }),
    environment: env('US prod', 'billing', 3),
    path: '/',
    status: Status.Queued,
    isActive: true,
    authentication: { name: 'Vercel (Acme)' },
  },
] as unknown as EnvironmentSyncType[]

const items = (searchApps = true) => syncs.map((sync) => searchableSync(sync, { searchApps }))
const find = (query: string, filter: Partial<SyncFilter> = {}, searchApps = true) =>
  items(searchApps)
    .filter((item) =>
      syncMatches(item, parseSyncSearch(query), { ...EMPTY_SYNC_FILTER, ...filter })
    )
    .map(({ sync }) => sync.id)
const ALL = syncs.map((sync) => sync.id)

describe('searching syncs', () => {
  it.each([
    ['', ALL],
    ['  ', ALL],
    // Service, destination, app, environment, folder and credentials
    ['github', ['storefront-dev', 'billing-prod']],
    ['shop-web', ['storefront-prod']],
    ['acme/billing', ['billing-prod']],
    ['storefront', ['storefront-prod', 'storefront-dev']],
    ['development', ['storefront-dev']],
    ['/backend', ['storefront-dev', 'billing-prod']],
    ['bot', ['storefront-dev']],
    ['paused', ['billing-prod']],
    ['no credentials', ['billing-prod']],
    // Every word has to match, in any field
    ['vercel billing', ['billing-us']],
    ['PRODUCTION vercel', ['storefront-prod']],
    ['"us pr', ['billing-us']],
    ["don't", []],
    ['nothing-like-this', []],
    // Not a field to narrow by, though every object has one of that name
    ['constructor:acme', []],
    ['toString:acme', []],
  ])('finds %j', (query, expected) => {
    expect(find(query)).toEqual(expected)
  })

  it.each([
    ['service:vercel', ['storefront-prod', 'billing-us']],
    ['provider:git', ['storefront-dev', 'billing-prod']],
    // Not the repo or project of the same name
    ['app:billing', ['billing-prod', 'billing-us']],
    ['env:production', ['storefront-prod', 'billing-prod']],
    ['env:"us prod"', ['billing-us']],
    ['folder:/backend', ['storefront-dev', 'billing-prod']],
    ['folder:/', ['storefront-prod', 'billing-us']],
    ['credential:acme', ['storefront-prod', 'billing-us']],
    // A paused sync's last failure isn't one to act on
    ['is:failing', ['storefront-dev']],
    ['is:failed', ['storefront-dev']],
    ['is:queued', ['billing-us']],
    ['is:synced', ['storefront-prod']],
    ['is:no-credentials', ['billing-prod']],
    // Either value of one, and every one
    ['is:failing is:paused', ['storefront-dev', 'billing-prod']],
    ['app:billing service:github', ['billing-prod']],
    ['Env:Production jobs', ['billing-prod']],
    // Still being typed
    ['env:', ALL],
    ['env:"', ALL],
    ['env:"us pr', ['billing-us']],
    ["env:'us pr", ['billing-us']],
    ['vercel env:"us pr', ['billing-us']],
    ['is:pau', ['billing-prod']],
    ['is:unheard-of', []],
  ])('narrows to one field with %s', (query, expected) => {
    expect(find(query)).toEqual(expected)
  })

  it("doesn't look through the app's name in a list of one app's syncs", () => {
    expect(find('billing', {}, false)).toEqual(['billing-prod', 'billing-us'])
    expect(find('storefront', {}, false)).toEqual(['storefront-dev'])
  })

  it('takes any value of a filter, but needs every filter and the search to match', () => {
    expect(find('', { env: ['production', 'us prod'] })).toEqual([
      'storefront-prod',
      'billing-prod',
      'billing-us',
    ])
    expect(find('', { env: ['production', 'us prod'], service: ['vercel'] })).toEqual([
      'storefront-prod',
      'billing-us',
    ])
    expect(find('billing', { service: ['vercel'] })).toEqual(['billing-us'])
    expect(find('', { status: ['credentials'] })).toEqual(['billing-prod'])
  })

  it('lists the values to filter by, with how many syncs have each', () => {
    const options = (facet: Parameters<typeof syncFacetOptions>[1]) =>
      syncFacetOptions(items(), facet).map(({ label, count }) => [label, count])
    expect(options('status')).toEqual([
      ['Failing', 1],
      ['No credentials', 1],
      ['Syncing', 1],
      ['Paused', 1],
      ['Synced', 1],
    ])
    // In the environments' order, and one entry for the two apps' Production
    expect(options('env')).toEqual([
      ['Development', 1],
      ['Production', 2],
      ['US prod', 1],
    ])
    expect(options('app')).toEqual([
      ['billing', 2],
      ['storefront', 2],
    ])
    expect(options('folder')).toEqual([
      ['/', 2],
      ['/backend', 1],
      ['/backend/jobs', 1],
    ])
  })
})
