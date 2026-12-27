import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { EnvironmentSyncType } from '@/apollo/graphql'
import { ServiceInfo } from '@/components/syncing/ServiceInfo'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const sync = (service: string, options: object) =>
  ({ serviceInfo: { id: service }, options: JSON.stringify(options) }) as EnvironmentSyncType

describe('ServiceInfo', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  const text = async (service: string, options: object, showMetadata = false) => {
    await act(async () =>
      root.render(<ServiceInfo sync={sync(service, options)} showMetadata={showMetadata} />)
    )
    return Array.from(container.firstElementChild!.children)
      .map((part) => part.textContent)
      .filter(Boolean)
  }

  it.each([
    [
      'vercel',
      {
        team: { id: 't', name: 'Acme' },
        project: { id: 'p', name: 'web' },
        environment: 'preview',
        secret_type: 'plain',
      },
      ['Acme / web', '(preview)'],
    ],
    // Older Vercel syncs have no team
    [
      'vercel',
      { project: { id: 'p', name: 'web' }, environment: 'production' },
      ['web', '(production)'],
    ],
    [
      'github_actions',
      { owner: 'acme', repo_name: 'web', environment_name: 'production' },
      ['acme/web', '(production)'],
    ],
    ['github_dependabot', { owner: 'acme', repo_name: 'web' }, ['acme/web']],
    [
      'github_actions',
      { org_sync: true, org: 'acme', visibility: 'private' },
      ['acme', '(private repos)'],
    ],
    ['cloudflare_pages', { project_name: 'web', environment: 'preview' }, ['web', '(preview)']],
    [
      'railway',
      {
        project: { id: '1', name: 'shop' },
        environment: { id: '2', name: 'production' },
        service: { id: '3', name: 'api' },
      },
      ['shop / api', '(production)'],
    ],
    ['gitlab_ci', { resource_path: 'acme/web', environment_scope: '*' }, ['acme/web']],
    [
      'gitlab_ci',
      { resource_path: 'acme/web', environment_scope: 'review/*' },
      ['acme/web', '(review/*)'],
    ],
    [
      'azure_key_vault',
      { vault_uri: 'https://acme-prod.vault.azure.net', sync_mode: 'blob', secret_name: 'env' },
      ['acme-prod', '(env)'],
    ],
    [
      'netlify',
      {
        account: { id: 'a', name: 'Acme' },
        site: { id: 's', name: 'web' },
        context: 'branch',
        branch: 'staging',
        secret: false,
      },
      ['web', '(staging branch)'],
    ],
    ['some_new_service', {}, ['some_new_service']],
  ])('describes a %s sync', async (service, options, expected) => {
    expect(await text(service, options)).toEqual(expected)
  })

  it('shows ids on a line of their own only when asked to', async () => {
    const options = { project_name: 'api', project_ref: 'abcdefghijklmnop' }
    expect(await text('supabase_edge_functions', options)).toEqual(['api'])
    expect(await text('supabase_edge_functions', options, true)).toEqual([
      'api',
      'abcdefghijklmnop',
    ])
  })

  it('shows a Parameter Store sync by its path, with its region and KMS key', async () => {
    const options = { parameter_path: '/web/production', region: 'us-east-1' }
    expect(await text('aws_parameter_store', options, true)).toEqual([
      '/web/production',
      'us-east-1',
    ])
    expect(
      await text('aws_parameter_store', { ...options, kms_key_id: 'alias/phase' }, true)
    ).toEqual(['/web/production', 'us-east-1 · alias/phase'])
  })
})
