import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { KeyFit, useHeldFit } from '@/app/[team]/apps/[app]/_hooks/useHeldFit'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const fit = (longestKeyChars: number): KeyFit => ({
  longestKeyChars,
  longestFolderChars: 0,
  maxRowDepth: 0,
  maxTagCount: 0,
  maxRowNumber: 0,
})

describe('useHeldFit', () => {
  let container: HTMLDivElement
  let root: Root
  let held = fit(0)

  const Probe = (props: {
    fit: KeyFit
    complete: boolean
    scope: string
    seed?: KeyFit | null
  }) => {
    held = useHeldFit(props.fit, props.complete, props.scope, props.seed)
    return null
  }
  const render = (keyChars: number, complete: boolean, scope = 'app:/', seed?: KeyFit | null) =>
    act(async () => {
      root.render(<Probe fit={fit(keyChars)} complete={complete} scope={scope} seed={seed} />)
    })

  beforeEach(() => {
    container = document.createElement('div')
    root = createRoot(container)
  })
  afterEach(() => act(async () => root.unmount()))

  it('keeps the fit while an env is still decrypting, and counts again once every env is in', async () => {
    await render(30, true)
    expect(held.longestKeyChars).toBe(30)

    // A hidden env is read again: its rows, the longest key among them, are out for a moment
    await render(26, false)
    expect(held.longestKeyChars).toBe(30)

    // Back in, without that key
    await render(26, true)
    expect(held.longestKeyChars).toBe(26)
  })

  it("starts from the last visit's fit until every env has been counted once", async () => {
    // Before the saved layout is read, then with the env shown decrypted and the others on the way
    await render(0, false, 'app:/', undefined)
    await render(26, false, 'app:/', fit(30))
    expect(held.longestKeyChars).toBe(30)

    await render(28, true, 'app:/', fit(30))
    expect(held.longestKeyChars).toBe(28)

    // From then on the last visit's fit says nothing
    await render(20, false, 'app:/', fit(30))
    expect(held.longestKeyChars).toBe(28)
  })

  it('holds nothing over from another folder', async () => {
    await render(30, true, 'app:/')
    await render(12, false, 'app:/backend')
    expect(held.longestKeyChars).toBe(12)
  })
})
