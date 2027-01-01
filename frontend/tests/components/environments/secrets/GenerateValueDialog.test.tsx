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
import { GenerateSecretDialog } from '@/components/environments/secrets/GenerateValueDialog'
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
  const pills = () => Array.from(dialog()!.querySelectorAll<HTMLElement>('[role="radio"]'))
  const chosenFormat = () =>
    pills().find((pill) => pill.getAttribute('aria-checked') === 'true')?.textContent
  const slider = () => dialog()!.querySelector<HTMLInputElement>('input[type="range"]')!
  const generateButton = () =>
    Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === 'Use value'
    )!
  const dialogButton = (text: string) =>
    Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === text
    )!
  const preview = () => dialog()!.querySelector('output')!
  const setLength = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        lengthField(),
        text
      )
      lengthField().dispatchEvent(new Event('input', { bubbles: true }))
    })
  const pickFormat = (label: string) =>
    act(async () =>
      pills()
        .find((pill) => pill.textContent === label)!
        .click()
    )
  const slide = (to: number) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        slider(),
        String(to)
      )
      slider().dispatchEvent(new Event('input', { bubbles: true }))
    })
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
    expect(chosenFormat()).toBe('Alphanumeric')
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

  describe('the preview', () => {
    it('shows the value before it is used, and that value is what is written', async () => {
      await render(saved('s3cret'), saved('s3cret'))
      await openGenerator()
      const shown = preview().textContent!
      expect(shown).toMatch(/^[a-zA-Z0-9]{32}$/)
      expect(updateValue).not.toHaveBeenCalled()
      await generate()
      expect(written()![2]).toBe(shown)
    })

    it('is made again as the format or length changes, and on Regenerate', async () => {
      await render(saved(''), saved(''))
      await openGenerator()
      const first = preview().textContent!
      await pickFormat('Hex')
      expect(preview().textContent).toMatch(/^[0-9a-f]{32}$/)
      await slide(20)
      expect(preview().textContent).toMatch(/^[0-9a-f]{20}$/)
      const before = preview().textContent
      await act(async () => dialogButton('Regenerate').click())
      expect(preview().textContent).toMatch(/^[0-9a-f]{20}$/)
      expect(preview().textContent).not.toBe(before)
      expect(preview().textContent).not.toBe(first)
      const last = preview().textContent
      await generate()
      expect(written()![2]).toBe(last)
    })

    it('is empty, with nothing to use, while the length is not one', async () => {
      await render(saved(''), saved(''))
      await openGenerator()
      await setLength('0')
      expect(preview().textContent).toBe('')
      expect(dialogButton('Regenerate').disabled).toBe(true)
      expect(generateButton().disabled).toBe(true)
    })

    it('is kept out of session replays, and can be masked', async () => {
      await render(saved(''), saved(''))
      await openGenerator()
      expect(preview().classList.contains('ph-no-capture')).toBe(true)
      expect(preview().classList.contains('text-security-disc')).toBe(false)
      await act(async () => dialogButton('Mask').click())
      expect(preview().classList.contains('text-security-disc')).toBe(true)
      await act(async () => dialogButton('Reveal').click())
      expect(preview().classList.contains('text-security-disc')).toBe(false)
    })

    it('is not there for a role that cannot edit the value', async () => {
      await render(saved('s3cret'), saved('s3cret'), { canUpdateSecrets: false })
      await openMenu()
      expect(action()).toBeUndefined()
      expect(document.querySelector('output')).toBeNull()
    })

    it('never shows the saved value', async () => {
      await render(saved('s3cret-saved'), saved('s3cret-saved'))
      await openGenerator()
      expect(dialog()!.textContent).not.toContain('s3cret-saved')
    })
  })

  it('offers every format as a pill', async () => {
    await render(saved(''), saved(''))
    await openGenerator()
    expect(pills().map((pill) => pill.textContent)).toEqual([
      'Hex',
      'Alphanumeric',
      'Password',
      'Base64',
      'Base64 URL-safe',
      '128-bit key',
      '256-bit key',
      'Passphrase',
      'UUID',
    ])
  })

  it('marks the chosen format, and generates a password with symbols', async () => {
    await render(saved(''), saved(''))
    await openGenerator()
    await pickFormat('Password')
    expect(chosenFormat()).toBe('Password')
    expect(pills().filter((pill) => pill.getAttribute('aria-checked') === 'true')).toHaveLength(1)
    expect(pills().every((pill) => pill.tagName === 'BUTTON')).toBe(true)
    await generate()
    expect(written()![2]).toMatch(/^[a-zA-Z0-9!@#$%^&*()_+]{32}$/)
  })

  it('sets the length from the slider, which follows a typed length', async () => {
    await render(saved(''), saved(''))
    await openGenerator()
    expect(slider().value).toBe('32')
    await slide(64)
    expect(lengthField().value).toBe('64')
    await generate()
    expect(written()![2]).toMatch(/^[a-zA-Z0-9]{64}$/)

    // Past its end, the slider stays there and the typed length is what counts
    await openGenerator()
    await setLength('500')
    expect(slider().value).toBe('128')
    await generate()
    expect(written()![2]).toHaveLength(500)
  })

  it('counts a passphrase in words, and keeps the length in characters for the other formats', async () => {
    await render(saved(''), saved(''))
    await openGenerator()
    await setLength('40')
    await pickFormat('Passphrase')
    expect(dialog()!.textContent).toContain('Words')
    expect(lengthField().value).toBe('6')
    expect([slider().min, slider().max]).toEqual(['3', '24'])
    expect(dialog()!.textContent).toContain('6 random words, about 66 bits.')
    await slide(8)
    await generate()
    expect(written()![2]).toMatch(/^[a-z]+(-[a-z]+){7}$/)

    // Remembered in words; the length in characters was kept aside
    await openGenerator()
    expect(chosenFormat()).toBe('Passphrase')
    expect(lengthField().value).toBe('8')
    await setLength('25')
    expect(generateButton().disabled).toBe(true)
    // A count of words is never taken as a length in characters
    await pickFormat('Hex')
    expect(lengthField().value).not.toBe('25')
    expect(generateButton().disabled).toBe(false)
  })

  it('generates a UUID, which has no length to set', async () => {
    await render(saved(''), saved(''))
    await openGenerator()
    await pickFormat('UUID')
    expect(lengthField().disabled).toBe(true)
    expect(lengthField().value).toBe('36')
    await generate()
    expect(written()![2]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
  })

  it('fixes the length of the key formats', async () => {
    await render(saved(''), saved(''))
    await openGenerator()
    await setLength('20')
    await pickFormat('256-bit key')
    expect(lengthField().disabled).toBe(true)
    expect(slider().disabled).toBe(true)
    expect(lengthField().value).toBe('64')
    expect(slider().value).toBe('64')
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
    await pickFormat('Base64 URL-safe')
    await setLength('24')
    await generate()
    expect(written()![2]).toMatch(/^[A-Za-z0-9_-]{24}$/)

    await openGenerator()
    expect(chosenFormat()).toBe('Base64 URL-safe')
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
    expect(dialog()!.textContent).not.toContain('deploy')
    expect(dialog()!.querySelector('.ph-no-capture')!.textContent).toBe('TOKEN')
  })
})

describe('Generate a secret, from the New Secret menu', () => {
  let container: HTMLDivElement
  let root: Root
  const onUse = jest.fn()
  const ref = React.createRef<{ openModal: () => void }>()
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
  const button = (text: string) =>
    Array.from(dialog().querySelectorAll<HTMLButtonElement>('button')).find(
      (item) => item.textContent === text
    )!
  const open = async (envCount: number) => {
    await act(async () =>
      root.render(<GenerateSecretDialog ref={ref} envCount={envCount} onUse={onUse} />)
    )
    await act(async () => ref.current!.openModal())
  }

  beforeEach(() => {
    onUse.mockClear()
    window.localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('hands over the value shown and its format, for the other environments to be made from', async () => {
    await open(3)
    expect(dialog().textContent).toContain('Each of the 3 environments shown gets its own value.')
    const shown = dialog().querySelector('output')!.textContent
    await act(async () => button('Add secret').click())
    expect(onUse).toHaveBeenCalledTimes(1)
    expect(onUse).toHaveBeenCalledWith(shown, { type: 'alphanumeric', length: 32 })
  })

  it('says nothing of other environments when one is shown', async () => {
    await open(1)
    expect(dialog().textContent).not.toContain('gets its own value')
    expect(dialog().querySelector('output')!.classList.contains('ph-no-capture')).toBe(true)
  })
})
