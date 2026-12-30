import { vaultSecretsPath } from '@/utils/syncing/vault'

describe('vaultSecretsPath', () => {
  test.each([
    ['phase-console-kv-sync/', 'web/production', 'phase-console-kv-sync/data/web/production'],
    ['secret', 'web/production', 'secret/data/web/production'],
    ['secret//', '/web/production', 'secret/data/web/production'],
    [' kv2 ', ' web ', 'kv2/data/web'],
  ])('joins the engine %j and the path %j', (engine, path, expected) => {
    expect(vaultSecretsPath(engine, path)).toBe(expected)
  })
})
