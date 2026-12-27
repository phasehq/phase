import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'
import { WebAuthPicker, WebAuthPickerOption } from '@/components/webauth/WebAuthPicker'

// The sync path picker lends its key hints; nothing else of it is loaded here
jest.mock('@/components/syncing/SyncPathInput', () => ({
  Kbd: ({ children }: { children: React.ReactNode }) => <kbd>{children}</kbd>,
  EnterHint: () => null,
}))
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

// Browser APIs Headless UI uses that jsdom lacks
const globals = globalThis as unknown as Record<string, unknown>
globals.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const elementPrototype = Element.prototype as unknown as Record<string, unknown>
elementPrototype.getAnimations ??= () => []
elementPrototype.scrollIntoView ??= () => {}

const options: WebAuthPickerOption[] = [
  {
    value: 'sa-1',
    name: 'deploy-bot',
    icon: <i data-mark="deploy-bot" />,
    detail: <span>Service</span>,
    href: '/acme/access/service-accounts/sa-1',
  },
  {
    value: 'sa-2',
    name: 'ci-runner',
    icon: <i data-mark="ci-runner" />,
    href: '/acme/access/service-accounts/sa-2',
  },
  {
    value: 'sa-3',
    name: 'admin-bot',
    icon: <i data-mark="admin-bot" />,
    disabled: true,
    note: 'You cannot make a token for it',
  },
]

describe('the searchable list of what to sign in as', () => {
  let container: HTMLDivElement
  let root: Root
  let onChange: jest.Mock

  const render = async (value = '', extra: Record<string, unknown> = {}) => {
    await act(async () => {
      root.render(
        <WebAuthPicker
          id="picker"
          value={value}
          onChange={onChange}
          options={options}
          placeholder="Search service accounts"
          heading="Service accounts in acme"
          noun="service account"
          {...extra}
        />
      )
    })
    return container.querySelector('input') as HTMLInputElement
  }

  const wait = () => new Promise((resolve) => setTimeout(resolve, 20))
  const focus = async (input: HTMLInputElement) => {
    await act(async () => {
      input.focus()
      await wait()
    })
  }
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await wait()
    })
  }
  const press = async (element: HTMLElement, key: string) => {
    await act(async () => {
      element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await wait()
    })
  }
  const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
  const names = () => rows().map((row) => row.querySelector('[title]')?.textContent)

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    onChange = jest.fn()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  test('closed, it shows the chosen name and its mark, or the placeholder', async () => {
    const empty = await render()
    expect(empty.value).toBe('')
    expect(empty.placeholder).toBe('Search service accounts')
    expect(empty.id).toBe('picker')
    expect(rows()).toHaveLength(0)

    const chosen = await render('sa-2')
    expect(chosen.value).toBe('ci-runner')
    expect(container.querySelector('[data-mark="ci-runner"]')).toBeTruthy()
  })

  test('focusing it lists everything, under a heading with the count', async () => {
    await focus(await render())
    expect(names()).toEqual(['deploy-bot', 'ci-runner', 'admin-bot'])
    expect(document.body.textContent).toContain('Service accounts in acme')
    expect(document.body.textContent).toContain('3 service accounts')
    expect(rows()[0].textContent).toContain('Service')
  })

  test('typing searches the names, whatever the case', async () => {
    const input = await render()
    await focus(input)
    await type(input, 'BOT')
    expect(names()).toEqual(['deploy-bot', 'admin-bot'])
    await type(input, 'zzz')
    expect(rows()).toHaveLength(0)
    expect(document.body.textContent).toContain('No matching service accounts')
  })

  test('the arrow keys and Enter choose a row', async () => {
    const input = await render()
    await focus(input)
    await type(input, 'ci')
    await press(input, 'ArrowDown')
    await press(input, 'Enter')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('sa-2')
  })

  test('one that cannot be chosen says why and is never picked', async () => {
    const input = await render()
    await focus(input)
    const blocked = rows()[2]
    expect(blocked.getAttribute('aria-disabled')).toBe('true')
    expect(blocked.textContent).toContain('You cannot make a token for it')
    await act(async () => {
      blocked.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      blocked.click()
      await wait()
    })
    expect(onChange).not.toHaveBeenCalled()
  })

  test('each row links to its own page in a new tab, without choosing the row', async () => {
    await focus(await render())
    const link = rows()[0].querySelector('a')!
    expect(link.getAttribute('href')).toBe('/acme/access/service-accounts/sa-1')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(link.getAttribute('aria-label')).toBe('Open deploy-bot in a new tab')
    await act(async () => {
      link.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      await wait()
    })
    expect(onChange).not.toHaveBeenCalled()
    // A row with no page has no link
    expect(rows()[2].querySelector('a')).toBeNull()
  })

  test('the chosen row is ticked', async () => {
    await focus(await render('sa-1'))
    expect(rows()[0].querySelector('svg')).toBeTruthy()
    expect(rows()[1].querySelector('.text-emerald-500')).toBeNull()
    expect(rows()[0].querySelector('.text-emerald-500')).toBeTruthy()
  })

  test('disabled, it cannot be opened', async () => {
    const input = await render('sa-1', { disabled: true })
    expect(input.disabled).toBe(true)
  })
})
