import React, { act, useState } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { EnvironmentType, SecretType } from '@/apollo/graphql'

// The row's dialogs load GraphQL documents; none of them opens here
jest.mock('@/components/environments/secrets/HistoryDialog', () => ({ HistoryDialog: () => null }))
jest.mock('@/components/environments/secrets/OverrideDialog', () => ({
  OverrideDialog: () => null,
}))
jest.mock('@/components/environments/secrets/ShareSecretDialog', () => ({
  ShareSecretDialog: () => null,
}))
jest.mock('@/components/environments/secrets/TagsDialog', () => ({ TagsDialog: () => null }))
jest.mock('@/components/environments/secrets/CommentDialog', () => ({
  CommentDialog: () => null,
}))

import { AppSecretRow } from '@/app/[team]/apps/[app]/_components/AppSecretRow'
import { AppSecret } from '@/app/[team]/apps/[app]/types'
import { SecretReferenceContext } from '@/contexts/secretReferenceContext'
import { OrgApp, ReferenceContext } from '@/utils/secretReferences'
import { buildKeyNameIndex } from '@/utils/secretKeySuggestions'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const dev = { id: 'dev', name: 'Development' } as EnvironmentType
const columns = [{ env: dev, checked: true, pending: false }]

const orgApp = (name: string, keys: string[]): OrgApp => ({
  id: name,
  name,
  envNames: ['Development'],
  envIds: {},
  envSecretKeys: { development: keys },
  envRootKeys: {},
  folderKeys: {},
  envFolderKeys: {},
  secretIdLookup: {},
})

const keyNames = buildKeyNameIndex([
  orgApp('api', ['DATABASE_URL', 'DATABASE_HOST', 'REDIS_URL']),
  orgApp('worker', ['DATABASE_URL', 'DATABASE_POOL']),
])

const secret = (key: string, value: string) =>
  ({ id: `s-${key}`, key, value, comment: '', tags: [], path: '/' }) as unknown as SecretType

const row = (key: string, value = 'v'): AppSecret => ({
  id: 'row-1',
  key,
  path: '/',
  envs: [{ env: dev, secret: secret(key, value) }],
})

describe('AppSecretRow key autocomplete', () => {
  let container: HTMLDivElement
  let root: Root
  const updateKey = jest.fn()
  const updateValue = jest.fn()
  let taken: string[] = []

  const context = {
    keyNames: () => keyNames,
    takenKeysAt: (path: string) => new Set(path === '/' ? taken : []),
  } as Partial<ReferenceContext> as ReferenceContext

  /** A row that keeps its key, as the grid does */
  const Grid = ({
    initial,
    server,
    canUpdate = true,
  }: {
    initial: AppSecret
    server?: AppSecret
    canUpdate?: boolean
  }) => {
    const [client, setClient] = useState(initial)
    return (
      <SecretReferenceContext.Provider value={context}>
        <table>
          <tbody>
            <AppSecretRow
              index={0}
              depth={0}
              clientAppSecret={client}
              serverAppSecret={server}
              columns={columns}
              isDuplicate={false}
              selected={false}
              selecting={false}
              toggleSelected={() => {}}
              revealedEnvIds={new Set()}
              revealed={false}
              highlightedEnvId={null}
              canUpdateSecrets={canUpdate}
              canDeleteSecrets
              canCreateLockbox
              updateKey={(id, key) => {
                updateKey(id, key)
                setClient((prev) => ({
                  ...prev,
                  key,
                  envs: prev.envs.map((entry) => ({
                    ...entry,
                    secret: entry.secret && { ...entry.secret, key },
                  })),
                }))
              }}
              updateValueType={() => {}}
              updateTags={() => {}}
              updateComment={() => {}}
              updateValue={updateValue}
              addEnvValue={() => {}}
              deleteEnvValue={() => {}}
              deleteKey={() => {}}
              logReads={() => {}}
            />
          </tbody>
        </table>
      </SecretReferenceContext.Provider>
    )
  }

  const render = (props: Parameters<typeof Grid>[0]) =>
    act(async () => root.render(<Grid {...props} />))
  const keyInput = () => container.querySelector<HTMLInputElement>('td input')!
  const options = () =>
    Array.from(container.querySelectorAll('[role="option"]')).map(
      (option) => option.querySelector('span.truncate')!.textContent
    )
  const frame = () =>
    act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })

  const type = async (text: string, inputType = 'insertText') => {
    const input = keyInput()
    await act(async () => input.focus())
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setValue.call(input, text)
      input.setSelectionRange(text.length, text.length)
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }))
    })
    await frame()
  }

  /** Presses a key in the key input; true when the editor claimed it */
  const press = async (key: string) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    await act(async () => {
      keyInput().dispatchEvent(event)
    })
    await frame()
    return event.defaultPrevented
  }

  beforeAll(() => {
    // jsdom has no layout: the dropdown scrolls its active option into view
    Element.prototype.scrollIntoView = jest.fn()
  })

  beforeEach(() => {
    updateKey.mockClear()
    updateValue.mockClear()
    taken = []
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('offers nothing on focus alone', async () => {
    await render({ initial: row('DATABASE') })
    await act(async () => keyInput().focus())
    await frame()

    expect(options()).toEqual([])
  })

  it("offers other apps' key names for a new row once a character is typed", async () => {
    await render({ initial: row('') })
    await type('d')

    expect(keyInput().value).toBe('D')
    // Names starting with it first, then one that only contains it
    expect(options()).toEqual(['DATABASE_URL', 'DATABASE_HOST', 'DATABASE_POOL', 'REDIS_URL'])
  })

  it('offers them for a rename of a saved key', async () => {
    await render({ initial: row('REDIS'), server: row('REDIS') })
    await type('REDIS_')

    expect(options()).toEqual(['REDIS_URL'])
  })

  it('leaves out keys already at the row’s path', async () => {
    taken = ['DATABASE_URL']
    await render({ initial: row('') })
    await type('data')

    expect(options()).toEqual(['DATABASE_HOST', 'DATABASE_POOL'])
  })

  it('picks with the arrow keys and Enter, filling the key only', async () => {
    await render({ initial: row('', 'keep-me') })
    await type('data')
    updateKey.mockClear()

    expect(await press('ArrowDown')).toBe(true)
    expect(await press('Enter')).toBe(true)

    expect(updateKey).toHaveBeenCalledTimes(1)
    expect(updateKey).toHaveBeenCalledWith('row-1', 'DATABASE_HOST')
    expect(updateValue).not.toHaveBeenCalled()
    expect(keyInput().value).toBe('DATABASE_HOST')
    expect(container.querySelector('textarea')!.value).toBe('keep-me')
    expect(options()).toEqual([])
    expect(document.activeElement).toBe(keyInput())
  })

  it('wraps around with ArrowUp', async () => {
    await render({ initial: row('') })
    await type('data')
    await press('ArrowUp')
    await press('Tab')

    expect(keyInput().value).toBe('DATABASE_POOL')
  })

  it('picks the first suggestion with Tab and stays in the key', async () => {
    await render({ initial: row('') })
    await type('redis')

    expect(await press('Tab')).toBe(true)
    expect(keyInput().value).toBe('REDIS_URL')
    expect(document.activeElement).toBe(keyInput())
  })

  it('picks on a click', async () => {
    await render({ initial: row('') })
    await type('data')
    await act(async () => {
      container
        .querySelectorAll('[role="option"]')[2]
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })

    expect(keyInput().value).toBe('DATABASE_POOL')
  })

  it('closes on Escape and keeps what was typed', async () => {
    await render({ initial: row('') })
    await type('data')
    updateKey.mockClear()

    expect(await press('Escape')).toBe(false)
    expect(options()).toEqual([])
    expect(keyInput().value).toBe('DATA')
    expect(updateKey).not.toHaveBeenCalled()
  })

  it('closes when the key loses focus', async () => {
    await render({ initial: row('') })
    await type('data')
    await act(async () => keyInput().blur())

    expect(options()).toEqual([])
  })

  it('leaves the keys alone while no list is open', async () => {
    await render({ initial: row('') })
    // Nothing in any app starts with this
    await type('zzz')
    expect(options()).toEqual([])
    updateKey.mockClear()

    expect(await press('Enter')).toBe(false)
    expect(await press('ArrowDown')).toBe(false)
    expect(await press('ArrowUp')).toBe(false)
    expect(await press('Escape')).toBe(false)
    expect(updateKey).not.toHaveBeenCalled()

    // Tab still moves on to the row's value
    expect(await press('Tab')).toBe(true)
    expect(document.activeElement).toBe(container.querySelector('textarea'))
  })

  it('takes a pasted key as it is: no list, and Tab moves on', async () => {
    await render({ initial: row('') })
    await type('database', 'insertFromPaste')

    expect(keyInput().value).toBe('DATABASE')
    expect(options()).toEqual([])
    await press('Tab')
    expect(keyInput().value).toBe('DATABASE')
    expect(document.activeElement).toBe(container.querySelector('textarea'))
  })

  it('closes an open list on a paste', async () => {
    await render({ initial: row('') })
    await type('data')
    await type('database', 'insertFromPaste')

    expect(options()).toEqual([])
  })

  it('offers nothing after a suggestion is typed out in full', async () => {
    await render({ initial: row('') })
    await type('REDIS_URL')

    expect(options()).toEqual([])
  })
})
