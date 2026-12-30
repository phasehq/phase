import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'
// react-syntax-highlighter ships ESM that Jest does not transform.
jest.mock('@/components/common/JsonBlock', () => ({
  JsonBlock: ({ data }: any) => <pre>{JSON.stringify(data, null, 2)}</pre>,
}))

import { EnvironmentSyncEventType } from '@/apollo/graphql'
import { SyncHistory } from '@/components/syncing/SyncHistory'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
// A browser API Headless UI uses that jsdom lacks
const elementPrototype = Element.prototype as unknown as Record<string, unknown>
elementPrototype.getAnimations ??= () => []

describe("a run's log", () => {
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

  const logs = async (meta: unknown) => {
    const run = {
      id: 'run-1',
      status: 'FAILED',
      createdAt: '2026-06-01T11:00:00Z',
      meta: typeof meta === 'string' ? meta : JSON.stringify(meta),
    } as unknown as EnvironmentSyncEventType
    await act(async () => root.render(<SyncHistory history={[run]} openLatest />))
    return Array.from(container.querySelectorAll('pre'), (pre) => pre.textContent)
  }

  it("formats the provider's JSON apart from the sentence it's in", async () => {
    expect(await logs({ message: 'Error syncing secrets: {"errors":[{"code":7003}]}' })).toEqual([
      'Error syncing secrets:',
      '{\n  "errors": [\n    {\n      "code": 7003\n    }\n  ]\n}',
    ])
  })

  it.each([
    ['a message', { message: 'Secrets synced\nsuccessfully' }, 'Secrets synced\nsuccessfully'],
    ['an error', { error: 'No secrets to sync.' }, 'No secrets to sync.'],
    ['neither', { response_code: 500 }, '{\n  "response_code": 500\n}'],
    ['an object for a message', { message: { code: 1 } }, '{\n  "code": 1\n}'],
    ['nothing', null, 'No logs available'],
    ['text that is not JSON', 'Timed out', 'Timed out'],
  ])('shows a log with %s', async (_, meta, shown) => {
    expect(await logs(meta)).toEqual([shown])
  })
})
