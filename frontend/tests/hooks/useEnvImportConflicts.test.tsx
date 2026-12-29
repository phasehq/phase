import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'
import { useEnvImportConflicts } from '@/hooks/useEnvImportConflicts'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('useEnvImportConflicts', () => {
  let root: Root
  let hook: ReturnType<typeof useEnvImportConflicts>

  const Consumer = () => {
    hook = useEnvImportConflicts()
    return null
  }

  const find = async (text: string) => {
    let found = false
    await act(async () => {
      found = hook.findConflicts(text)
    })
    return found
  }

  beforeEach(async () => {
    root = createRoot(document.createElement('div'))
    await act(async () => root.render(<Consumer />))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
  })

  test('starts resolving keys that repeat with different values, whatever their case', async () => {
    expect(await find('foo=1\nFOO=2\nSAME=x\nSAME=x\nONLY=y')).toBe(true)
    expect(hook.isResolving).toBe(true)
    expect(hook.conflicts.map(({ key }) => key)).toEqual(['FOO'])
  })

  test('has nothing to resolve when repeated values are identical', async () => {
    expect(await find('SAME=x\nSAME=x')).toBe(false)
    expect(hook.isResolving).toBe(false)
  })

  test('drops earlier choices when another file is checked', async () => {
    await find('A=1\nA=2')
    await act(async () => hook.setSelections({ A: hook.conflicts[0].occurrences[0].id }))
    await find('B=1\nB=2')

    expect(hook.conflicts.map(({ key }) => key)).toEqual(['B'])
    expect(hook.selections).toEqual({})
  })

  test('reset clears everything', async () => {
    await find('A=1\nA=2')
    await act(async () => hook.setSelections({ A: hook.conflicts[0].occurrences[0].id }))
    await act(async () => hook.reset())

    expect(hook).toMatchObject({ isResolving: false, conflicts: [], selections: {} })
  })
})
