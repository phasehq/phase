import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'
import { FaCheck } from 'react-icons/fa'

import { Button, ButtonProps } from '@/components/common/Button'
import { translatePage } from '@/tests/helpers/pageTranslation'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('Button', () => {
  let container: HTMLDivElement
  let root: Root

  const render = async (props: ButtonProps) => {
    await act(async () => root.render(<Button {...props}>Save</Button>))
  }
  const button = () => container.querySelector('button')!
  const spinners = () => button().querySelectorAll('[role="status"]').length
  const icons = () => button().querySelectorAll('svg').length

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('swaps its icon for a spinner while loading', async () => {
    await render({ icon: FaCheck })
    expect([icons(), spinners()]).toEqual([1, 0])

    await render({ icon: FaCheck, isLoading: true })
    expect([icons(), spinners()]).toEqual([0, 1])
    expect(button().disabled).toBe(true)
    // In the icon's place, before the label
    expect(button().textContent).toBe('Loading...Save')
  })

  it('shows the spinner where a trailing icon was', async () => {
    await render({ icon: FaCheck, iconPosition: 'right', isLoading: true })
    expect(button().textContent).toBe('SaveLoading...')
  })

  it.each(['sm', 'md', 'lg'] as const)('gives the spinner the size of a %s icon', async (size) => {
    const sizeOf = (el: Element) => el.getAttribute('class')!.match(/size-\S+/)![0]

    await render({ icon: FaCheck, size })
    const iconSize = sizeOf(button().querySelector('svg')!)

    await render({ icon: FaCheck, size, isLoading: true })
    expect(sizeOf(button().querySelector('[role="status"]')!.parentElement!)).toBe(iconSize)
  })

  it('keeps the space of its label under the spinner when it has no icon', async () => {
    await render({ isLoading: true })
    expect(button().querySelector('.invisible')!.textContent).toBe('Save')

    await render({})
    expect(button().querySelector('.invisible')).toBeNull()
  })

  // Translation replaces the label's text node, which nothing can then be inserted before
  it.each<[string, ButtonProps]>([
    ['no icon', {}],
    ['a leading icon', { icon: FaCheck }],
    ['a trailing icon', { icon: FaCheck, iconPosition: 'right' }],
  ])('starts and stops loading on a translated page, with %s', async (_name, props) => {
    await render(props)
    translatePage(container)

    await render({ ...props, isLoading: true })
    expect([icons(), spinners()]).toEqual([0, 1])
    expect(button().textContent).toContain('[Save]')

    translatePage(container)
    await render(props)
    expect([icons(), spinners()]).toEqual([props.icon ? 1 : 0, 0])
    expect(button().textContent).toBe('[Save]')
  })
})
