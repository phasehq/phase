import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { ApiSecretTypeChoices, EnvironmentType, SecretType } from '@/apollo/graphql'

// The cell's other dialogs load GraphQL documents; none of them opens here
jest.mock('@/components/environments/secrets/HistoryDialog', () => ({ HistoryDialog: () => null }))
jest.mock('@/components/environments/secrets/OverrideDialog', () => ({
  OverrideDialog: () => null,
}))
jest.mock('@/components/environments/secrets/ShareSecretDialog', () => ({
  ShareSecretDialog: () => null,
}))
jest.mock('@/components/environments/secrets/TagsDialog', () => ({ TagsDialog: () => null }))
jest.mock('@/hooks/useSecretReferenceAutocomplete', () => ({
  useSecretReferenceAutocomplete: () => ({
    suggestions: [],
    activeIndex: 0,
    isOpen: false,
    handleChange: () => {},
    handleKeyDown: () => {},
    handleSelect: () => {},
    handleBlur: () => {},
    handleFocus: () => {},
    acceptSuggestion: () => {},
    navigateToSuggestion: () => {},
  }),
}))

import { EnvValueCell, EnvValueCellProps } from '@/app/[team]/apps/[app]/_components/EnvValueCell'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const env = { id: 'staging', name: 'Staging' } as EnvironmentType
const saved = (value: string, extra: Partial<SecretType> = {}) =>
  ({
    id: 's1',
    key: 'TOKEN',
    value,
    comment: '',
    tags: [],
    path: '/',
    type: ApiSecretTypeChoices.Secret,
    ...extra,
  }) as unknown as SecretType

describe('Generate value, in a value cell', () => {
  let container: HTMLDivElement
  let root: Root
  const updateValue = jest.fn()

  const cell = (
    client: SecretType | null,
    server: SecretType | null,
    props: Partial<EnvValueCellProps> = {}
  ) => (
    <EnvValueCell
      rowId="row-1"
      entry={{ env, secret: client }}
      serverEntry={{ env, secret: server }}
      rowKey="TOKEN"
      keyIsStagedForDelete={false}
      sameAsProd={null}
      inRotatingGroup={false}
      envRevealed={false}
      highlighted={false}
      canUpdateSecrets
      canDeleteSecrets
      canCreateLockbox
      updateValue={updateValue}
      updateType={() => {}}
      updateTags={() => {}}
      updateComment={() => {}}
      addValue={() => {}}
      deleteValue={() => {}}
      logReads={() => {}}
      {...props}
    />
  )
  const render = (...args: Parameters<typeof cell>) => act(async () => root.render(cell(...args)))

  // Its buttons mount once the cell is pointed at; the action is in the menu ⋯ opens
  const openMenu = async () => {
    await act(async () => {
      container
        .querySelector('.group\\/cell')!
        .dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click()
    )
  }
  // The menu and the dialog render into the page's body
  const menu = () => document.querySelector<HTMLElement>('[role="menu"]')
  const action = () =>
    Array.from(menu()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
      (button) => button.textContent === 'Generate value'
    )
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
  const openGenerator = async () => {
    await openMenu()
    await act(async () => action()!.click())
  }
  const lengthField = () => dialog()!.querySelector<HTMLInputElement>('input[type="number"]')!
  const formatButton = () =>
    dialog()!.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!
  const generateButton = () =>
    Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === 'Generate'
    )!
  const setLength = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        lengthField(),
        text
      )
      lengthField().dispatchEvent(new Event('input', { bubbles: true }))
    })
  const pickFormat = async (label: string) => {
    await act(async () => formatButton().click())
    const option = Array.from(dialog()!.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent === label
    )!
    await act(async () => option.click())
  }
  const generate = () => act(async () => generateButton().click())
  const written = () => updateValue.mock.calls.at(-1)

  beforeEach(() => {
    updateValue.mockClear()
    window.localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  describe('is offered', () => {
    it('on a saved value', async () => {
      await render(saved('s3cret'), saved('s3cret'))
      await openMenu()
      expect(action()).toBeDefined()
    })

    it('on an empty value', async () => {
      await render(saved(''), saved(''))
      await openMenu()
      expect(action()).toBeDefined()
    })

    it("on a new row's value, whatever the role", async () => {
      await render(saved(''), null, { canUpdateSecrets: false })
      await openMenu()
      expect(action()).toBeDefined()
    })

    it('on a sealed value, which can be typed over', async () => {
      const sealed = saved('', { type: ApiSecretTypeChoices.Sealed })
      await render(sealed, sealed)
      expect(container.querySelector('textarea')!.disabled).toBe(false)
      await openMenu()
      expect(action()).toBeDefined()
    })
  })

  describe('is not offered', () => {
    it('without permission to edit the value', async () => {
      await render(saved('s3cret'), saved('s3cret'), { canUpdateSecrets: false })
      await openMenu()
      expect(menu()).not.toBeNull()
      expect(action()).toBeUndefined()
    })

    it('on a rotating value', async () => {
      const rotating = saved('s3cret', { rotatingSecretId: 'rot-1' } as Partial<SecretType>)
      await render(rotating, rotating)
      await openMenu()
      expect(menu()).not.toBeNull()
      expect(action()).toBeUndefined()
    })

    it('on a value staged for delete', async () => {
      const staged = { ...saved('s3cret'), stagedForDelete: true } as SecretType
      await render(staged, saved('s3cret'))
      await openMenu()
      expect(action()).toBeUndefined()
    })

    it('on a key staged for delete', async () => {
      await render(saved('s3cret'), saved('s3cret'), { keyIsStagedForDelete: true })
      await openMenu()
      expect(action()).toBeUndefined()
    })

    it('in an env the key is missing from, until a value is added', async () => {
      await render(null, null)
      expect(container.querySelector('button[aria-haspopup="menu"]')).toBeNull()
    })
  })

  it('mounts its form only while it is open', async () => {
    await render(saved('s3cret'), saved('s3cret'))
    await openMenu()
    expect(dialog()).toBeNull()
    expect(document.querySelector('input[type="number"]')).toBeNull()
    await act(async () => action()!.click())
    expect(lengthField()).not.toBeNull()
  })

  it("writes the generated value to this env's cell, as typing does", async () => {
    await render(saved('s3cret'), saved('s3cret'))
    await openGenerator()
    expect(formatButton().textContent).toBe('Alphanumeric')
    expect(lengthField().value).toBe('32')
    await generate()

    expect(updateValue).toHaveBeenCalledTimes(1)
    const [rowId, envId, value] = written()!
    expect([rowId, envId]).toEqual(['row-1', 'staging'])
    expect(value).toMatch(/^[a-zA-Z0-9]{32}$/)
  })

  it('leaves the value masked or revealed as it was', async () => {
    const field = () => container.querySelector('textarea')!
    await render(saved('s3cret'), saved('s3cret'))
    expect(field().classList.contains('text-security-disc')).toBe(true)
    await openGenerator()
    await generate()
    await render(saved(written()![2]), saved('s3cret'))
    expect(field().classList.contains('text-security-disc')).toBe(true)
  })

  it('generates in the format and length chosen', async () => {
    await render(saved(''), saved(''))
    await openGenerator()
    await pickFormat('Hex')
    await setLength('48')
    await generate()
    expect(written()![2]).toMatch(/^[0-9a-f]{48}$/)
  })

  it('fixes the length of the key formats', async () => {
    await render(saved(''), saved(''))
    await openGenerator()
    await setLength('20')
    await pickFormat('256-bit key')
    expect(lengthField().disabled).toBe(true)
    expect(lengthField().value).toBe('64')
    await generate()
    expect(written()![2]).toMatch(/^[0-9a-f]{64}$/)

    await openGenerator()
    await pickFormat('128-bit key')
    expect(lengthField().disabled).toBe(true)
    await generate()
    expect(written()![2]).toMatch(/^[0-9a-f]{32}$/)

    // The length typed before is kept for the formats that take one
    await openGenerator()
    await pickFormat('Base64')
    expect(lengthField().disabled).toBe(false)
    expect(lengthField().value).toBe('20')
  })

  it.each(['0', '-4', '1025', '1.5', ''])(
    'generates nothing for a length of "%s"',
    async (text) => {
      await render(saved(''), saved(''))
      await openGenerator()
      await setLength(text)
      expect(generateButton().disabled).toBe(true)
      await act(async () =>
        dialog()!
          .querySelector('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      )
      expect(updateValue).not.toHaveBeenCalled()
    }
  )

  it('opens on the format and length last generated with', async () => {
    await render(saved(''), saved(''))
    await openGenerator()
    await pickFormat('Base64 URL')
    await setLength('24')
    await generate()
    expect(written()![2]).toMatch(/^[A-Za-z0-9_-]{24}$/)

    await openGenerator()
    expect(formatButton().textContent).toBe('Base64 URL')
    expect(lengthField().value).toBe('24')
  })

  it('keeps the value out of storage and the console', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      jest.spyOn(console, method).mockImplementation(() => {})
    )
    await render(saved(''), saved(''))
    await openGenerator()
    await generate()
    const value = written()![2] as string
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(value)
    for (const log of logs) {
      expect(JSON.stringify(log.mock.calls)).not.toContain(value)
      log.mockRestore()
    }
  })

  it('says so when it replaces a value, and keeps the key out of session replays', async () => {
    await render(saved('s3cret'), saved('s3cret'))
    await openGenerator()
    expect(dialog()!.textContent).toContain('Replaces the current value.')
    expect(dialog()!.querySelector('.ph-no-capture')!.textContent).toBe('TOKEN')
  })
})
