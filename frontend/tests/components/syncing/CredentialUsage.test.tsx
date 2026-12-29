import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'
import { CredentialUsageType, CredentialUseType } from '@/apollo/graphql'
import { CredentialUsage, credentialUsageSummary } from '@/components/syncing/CredentialUsage'

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const environment = { id: 'env-1', name: 'Production', app: { id: 'app-1', name: 'storefront' } }
const usedBy = (kind: string, id: string, extra = {}) =>
  ({ id, kind, name: id, service: 'aws', path: '/ci', environment, ...extra }) as CredentialUseType
const usage = (items: CredentialUseType[], hiddenCount = 0): CredentialUsageType => ({
  items,
  hiddenCount,
})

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
const render = (value: CredentialUsageType) =>
  act(async () => root.render(<CredentialUsage usage={value} team="acme" />))
const links = () => Array.from(container.querySelectorAll('a'))

test('links each use to where it is managed', async () => {
  await render(
    usage([
      usedBy('log_stream', 'audit', { environment: null, path: null }),
      usedBy('sync', 'sync-1', {
        name: 'AWS Secrets Manager',
        service: 'aws_secrets_manager',
        options: JSON.stringify({ secret_name: 'storefront/web' }),
      }),
      usedBy('dynamic_secret', 'deployer'),
      usedBy('rotating_secret', 'openai'),
    ])
  )

  expect(links().map((link) => link.getAttribute('href'))).toEqual([
    '/acme/integrations/log-streams',
    '/acme/apps/app-1/syncing?sync=sync-1&tab=settings',
    '/acme/apps/app-1/ci?envs=env-1&secret=deployer',
    '/acme/apps/app-1/ci?envs=env-1&secret=openai',
  ])
  // A sync goes by where it sends to, and what it is
  expect(links()[1].textContent).toContain('storefront/web')
  expect(links()[1].textContent).toContain('AWS Secrets Manager sync')
  expect(links()[2].textContent).toContain('deployerdynamic secretstorefront/Production/ci')
})

test('shows a few until asked for the rest', async () => {
  await render(usage(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => usedBy('dynamic_secret', id))))
  const button = container.querySelector('button')!
  expect(links()).toHaveLength(3)
  expect(button.textContent).toContain('Show 3 more')

  await act(async () => button.click())
  expect(links()).toHaveLength(6)
  expect(button.textContent).toContain('Show fewer')
})

test('shows four without a button for the last', async () => {
  await render(usage(['a', 'b', 'c', 'd'].map((id) => usedBy('dynamic_secret', id))))
  expect(links()).toHaveLength(4)
  expect(container.querySelector('button')).toBeNull()
})

test.each([
  [usage([]), 'Not in use'],
  [usage([], 2), "Used in 2 places you can't access"],
  [usage([usedBy('sync', 'a'), usedBy('sync', 'b')]), 'Used by 2 syncs'],
  [
    usage([usedBy('rotating_secret', 'a'), usedBy('sync', 'b'), usedBy('log_stream', 'c')], 1),
    "Used by 1 sync, 1 rotating secret, 1 log stream and 1 more you can't access",
  ],
])('sums up what uses it', (value, summary) => {
  expect(credentialUsageSummary(value)).toBe(summary)
})
