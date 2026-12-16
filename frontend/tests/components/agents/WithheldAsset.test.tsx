import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AppEnvironments } from '@/components/agents/WithheldAsset'
import { translatePage } from '@/tests/helpers/pageTranslation'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('AppEnvironments', () => {
  let container: HTMLDivElement
  let root: Root

  const show = (names: string[], hidden: number) =>
    act(async () =>
      root.render(
        <AppEnvironments
          environments={names.map((name) => ({ name }))}
          hiddenEnvironmentCount={hidden}
        />
      )
    )

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  // Translation replaces the names' text node, which React then can't swap for the hidden count
  test.each([
    ['after the names', ['Production', 'Staging'], "Production, Staging+1 more you can't access"],
    ['in place of None', [], "1 environment you can't access"],
  ])(
    'counts a hidden environment %s on a page the browser has translated',
    async (_name, names, shown) => {
      await show(names, 0)
      expect(container.textContent).toBe(names.join(', ') || 'None')

      translatePage(document.body)
      await show(names, 1)

      expect(container.textContent).toBe(shown)
      expect(container.querySelectorAll('[data-withheld]')).toHaveLength(1)
    }
  )
})
