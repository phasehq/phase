import React, { act, useState } from 'react'
import { createRoot, Root } from 'react-dom/client'
import EnvConflictResolution from '@/components/environments/secrets/import/EnvConflictResolution'
import { ConflictSelectionMap, groupEnvConflicts, parseEnvEntries } from '@/utils/secrets'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as any).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const conflicts = groupEnvConflicts(parseEnvEntries('FOO=one\nFOO=two\nBAR=\nBAR=set'))
const [foo, bar] = conflicts

describe('EnvConflictResolution', () => {
  let container: HTMLDivElement
  let root: Root
  let selections: ConflictSelectionMap
  const onContinue = jest.fn()

  const Harness = () => {
    const [current, setCurrent] = useState<ConflictSelectionMap>({})
    selections = current
    return (
      <EnvConflictResolution
        conflicts={conflicts}
        selections={current}
        onSelectionsChange={setCurrent}
        onBack={jest.fn()}
        onContinue={onContinue}
      />
    )
  }

  const button = (text: string) =>
    Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes(text))!
  const click = (element: Element) =>
    act(async () => {
      element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
  const pickFromMenu = async (item: string) => {
    const trigger = button('Resolve all conflicts')
    await act(async () => {
      trigger.focus()
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    })
    await click(button(item))
  }
  const panel = (key: string) => container.querySelector(`#conflict-${key}`)!

  beforeEach(async () => {
    onContinue.mockClear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => root.render(<Harness />))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  test('shows values in plain text, kept out of analytics', () => {
    const values = Array.from(container.querySelectorAll('[role="radio"]'))

    expect(values.map((value) => value.textContent)).toEqual(['one', 'two', '(empty value)', 'set'])
    values.forEach((value) => expect(value.closest('.ph-no-capture')).not.toBeNull())
    expect(container.textContent).not.toMatch(/reveal|hide all/i)
    expect(container.textContent).toContain('Select a value')
  })

  test('choosing a value updates the progress and opens the next conflict', async () => {
    expect(container.textContent).toContain('2 conflicts remaining')
    expect(panel('FOO').hasAttribute('inert')).toBe(false)
    expect(panel('BAR').hasAttribute('inert')).toBe(true)

    await click(container.querySelectorAll('[role="radio"]')[1])

    expect(selections).toEqual({ FOO: foo.occurrences[1].id })
    expect(container.textContent).toContain('1 conflict remaining')
    expect(container.textContent).toContain('Resolved 1 of 2')
    expect(panel('FOO').hasAttribute('inert')).toBe(true)
    expect(panel('BAR').hasAttribute('inert')).toBe(false)
  })

  test('continues only once every conflict is resolved', async () => {
    expect(button('Resolve 2 remaining conflicts').disabled).toBe(true)

    await pickFromMenu('Keep first')
    await click(button('Continue to preview'))

    expect(onContinue).toHaveBeenCalledTimes(1)
  })

  test('resolves all with the first or last occurrence, and clears the choices', async () => {
    await pickFromMenu('Keep first')
    expect(selections).toEqual({ FOO: foo.occurrences[0].id, BAR: bar.occurrences[0].id })

    await pickFromMenu('Keep last')
    expect(selections).toEqual({ FOO: foo.occurrences[1].id, BAR: bar.occurrences[1].id })

    await pickFromMenu('Clear all')
    expect(selections).toEqual({})
    expect(container.querySelector('[role="radio"][aria-checked="true"]')).toBeNull()
  })
})
