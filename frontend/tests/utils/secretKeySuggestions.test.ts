import { OrgApp } from '@/utils/secretReferences'
import {
  MAX_KEY_SUGGESTIONS,
  buildKeyNameIndex,
  suggestKeyNames,
} from '@/utils/secretKeySuggestions'

/** An app whose envs hold `keysByEnv` */
const orgApp = (id: string, keysByEnv: Record<string, string[]>): OrgApp => ({
  id,
  name: id,
  envNames: Object.keys(keysByEnv),
  envIds: {},
  envSecretKeys: keysByEnv,
  envRootKeys: {},
  folderKeys: {},
  envFolderKeys: {},
  secretIdLookup: {},
})

const apps = [
  orgApp('current', { development: ['ONLY_HERE', 'DATABASE_URL'] }),
  orgApp('api', {
    development: ['DATABASE_URL', 'DATABASE_HOST', 'REDIS_URL'],
    production: ['DATABASE_URL', 'READ_DATABASE_URL'],
  }),
  orgApp('worker', { development: ['DATABASE_URL', 'REDIS_URL', 'DATABASE_POOL'] }),
  orgApp('web', { development: ['database_url', 'API BASE'] }),
]

const offered = (typed: string, taken?: string[]) =>
  suggestKeyNames(buildKeyNameIndex(apps, 'current'), typed, new Set(taken)).map(
    (suggestion) => suggestion.insertText
  )

describe('buildKeyNameIndex', () => {
  it('lists each name once, with the apps that hold it', () => {
    const index = buildKeyNameIndex(apps, 'current')

    expect(index.find((entry) => entry.key === 'DATABASE_URL')?.apps).toEqual([
      'api',
      'worker',
      'web',
    ])
    expect(index.filter((entry) => entry.key === 'DATABASE_URL')).toHaveLength(1)
  })

  it('leaves out the current app', () => {
    const keys = buildKeyNameIndex(apps, 'current').map((entry) => entry.key)

    expect(keys).not.toContain('ONLY_HERE')
  })

  it('stores names as the key input would: upper case, spaces as underscores', () => {
    const keys = buildKeyNameIndex(apps, 'current').map((entry) => entry.key)

    expect(keys).toContain('API_BASE')
    expect(keys).not.toContain('database_url')
  })

  it('orders by app count, then by name', () => {
    expect(buildKeyNameIndex(apps, 'current').map((entry) => entry.key)).toEqual([
      'DATABASE_URL',
      'REDIS_URL',
      'API_BASE',
      'DATABASE_HOST',
      'DATABASE_POOL',
      'READ_DATABASE_URL',
    ])
  })
})

describe('suggestKeyNames', () => {
  it('offers nothing for an empty input', () => {
    expect(offered('')).toEqual([])
  })

  it('puts prefix matches first, then matches inside a name, each by app count', () => {
    expect(offered('DATABASE')).toEqual([
      'DATABASE_URL',
      'DATABASE_HOST',
      'DATABASE_POOL',
      'READ_DATABASE_URL',
    ])
    expect(offered('URL')).toEqual(['DATABASE_URL', 'REDIS_URL', 'READ_DATABASE_URL'])
  })

  it('matches whatever the case typed', () => {
    expect(offered('redis')).toEqual(['REDIS_URL'])
    expect(offered('api b')).toEqual(['API_BASE'])
  })

  it('leaves out the name typed in full', () => {
    expect(offered('DATABASE_URL')).toEqual(['READ_DATABASE_URL'])
  })

  it('leaves out names taken at the current path', () => {
    expect(offered('DATABASE', ['DATABASE_URL', 'DATABASE_POOL'])).toEqual([
      'DATABASE_HOST',
      'READ_DATABASE_URL',
    ])
  })

  it('caps the list, keeping prefix matches over the rest', () => {
    const many = [
      orgApp('a', {
        dev: Array.from({ length: 20 }, (_, i) => `KEY_${String(i).padStart(2, '0')}`),
      }),
      orgApp('b', { dev: Array.from({ length: 20 }, (_, i) => `MY_KEY_${i}`) }),
    ]
    const suggestions = suggestKeyNames(buildKeyNameIndex(many), 'KEY')

    expect(suggestions).toHaveLength(MAX_KEY_SUGGESTIONS)
    expect(suggestions.every((suggestion) => suggestion.insertText.startsWith('KEY_'))).toBe(true)
  })

  it('fills the list with inner matches when prefix matches run short', () => {
    const many = [
      orgApp('a', {
        dev: ['KEY_A', 'KEY_B', ...Array.from({ length: 20 }, (_, i) => `MY_KEY_${i}`)],
      }),
    ]
    const suggestions = suggestKeyNames(buildKeyNameIndex(many), 'KEY').map((s) => s.insertText)

    expect(suggestions).toHaveLength(MAX_KEY_SUGGESTIONS)
    expect(suggestions.slice(0, 2)).toEqual(['KEY_A', 'KEY_B'])
  })

  it('describes a suggestion by its app, or by how many apps hold it', () => {
    const suggestions = suggestKeyNames(buildKeyNameIndex(apps, 'current'), 'DATABASE')

    expect(suggestions[0]).toEqual({
      label: 'DATABASE_URL',
      insertText: 'DATABASE_URL',
      type: 'key',
      description: '3 apps',
      closesReference: true,
    })
    expect(suggestions[1].description).toBe('api')
  })
})
