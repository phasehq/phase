import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { PinnedDevice } from '@/components/webauth/PinnedDevice'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('a pinned token in a token list', () => {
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

  const device: any = {
    name: 'blackslab',
    keyKind: 'secure_enclave',
    fingerprint: '0123456789abcdef',
    model: 'MacBook Pro',
    chip: 'Apple M3 Max',
    os: 'macOS',
    osVersion: '27.2.1',
  }

  test('a tick, the device and DPoP, with the rest on hover', async () => {
    await act(async () => root.render(<PinnedDevice device={device} />))
    const field = container.querySelector('[data-testid="pinned-device"]')!
    expect(field.textContent).toBe('Pinned to blackslab (DPoP)')
    expect(field.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true')
    expect(field.querySelector('svg')!.getAttribute('class')).toContain('text-emerald-500')
    expect(field.getAttribute('title')).toBe(
      'MacBook Pro · Apple M3 Max · macOS 27.2.1 · Secure Enclave key (reported by the CLI) · ' +
        '0123456789abcdef'
    )
  })

  test('a device with no name is still said to be pinned', async () => {
    await act(async () => root.render(<PinnedDevice device={{ ...device, name: ' ' }} />))
    expect(container.textContent).toBe('Pinned to a device (DPoP)')
  })
})
