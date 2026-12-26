import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Input } from '@/components/common/Input'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const Field = ({ sealed }: { sealed?: boolean }) => {
  const [value, setValue] = useState('')
  return (
    <Input value={value} setValue={setValue} label="Secret access key" secret sealed={sealed} />
  )
}

describe('Input', () => {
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

  const input = () => container.querySelector('input')!
  const reveal = () => container.querySelector('button')
  const sealedMark = () => container.querySelector('[aria-label="Sealed value"]')
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input(),
        value
      )
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })

  test('a secret can be shown and masked again', async () => {
    await act(async () => root.render(<Field />))

    expect(sealedMark()).toBeNull()
    expect(input().type).toBe('password')
    await act(async () => reveal()!.click())
    expect(input().type).toBe('text')
  })

  test('a stored sealed value has nothing to reveal until a new one is typed', async () => {
    await act(async () => root.render(<Field sealed />))

    expect(reveal()).toBeNull()
    expect(sealedMark()?.getAttribute('title')).toContain('never shows this value')
    expect(input().type).toBe('password')

    await type('replacement')
    expect(sealedMark()).toBeNull()
    await act(async () => reveal()!.click())
    expect(input().type).toBe('text')

    // Cleared, the stored value stands again and the next one typed starts masked
    await type('')
    expect(reveal()).toBeNull()
    expect(sealedMark()).not.toBeNull()
    await type('another')
    expect(input().type).toBe('password')
  })
})
