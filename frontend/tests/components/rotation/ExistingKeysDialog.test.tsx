import { act, createRef } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { RotationExistingCredentialType } from '@/apollo/graphql'
import { ExistingKeysDialog } from '@/ee/components/secrets/rotation/ExistingKeysDialog'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
const key = (name: string, overrides: Partial<RotationExistingCredentialType>) => ({
  id: `123456789012:ci:${name}`,
  name,
  isActive: true,
  createdAt: daysAgo(400),
  lastUsedAt: null,
  lastUsedBy: '',
  lastUseKnown: true,
  metadata: { partition: 'aws' },
  ...overrides,
})
const inUse = key('AKIAINUSE', { lastUsedAt: daysAgo(0.1), lastUsedBy: 's3 in us-east-1' })
const unused = key('AKIAUNUSED', {})

const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!
const click = (el: HTMLElement) => act(async () => el.click())

let container: HTMLDivElement
let root: Root
const onConfirm = jest.fn()

const open = async (keys: RotationExistingCredentialType[], full: boolean) => {
  const ref = createRef<{ openModal: () => void; closeModal: () => void }>()
  await act(async () =>
    root.render(
      <ExistingKeysDialog
        ref={ref}
        keys={keys}
        full={full}
        nextRotation="the first rotation, in 30 days"
        confirmLabel="Confirm"
        loading={false}
        onConfirm={onConfirm}
        onClose={jest.fn()}
      />
    )
  )
  await act(async () => ref.current!.openModal())
}

beforeEach(() => {
  onConfirm.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

it('suggests the unused key, and deletes it only once accepted', async () => {
  await open([inUse, unused], true)
  expect(button('Confirm').disabled).toBe(true)

  await click(document.querySelector<HTMLElement>('[role="checkbox"]')!)
  await click(button('Confirm'))

  expect(onConfirm).toHaveBeenCalledWith([
    { id: unused.id, revokeNow: true },
    { id: inUse.id, revokeNow: false },
  ])
})

it('suggests neither key when both are in use', async () => {
  await open([inUse, key('AKIAALSO', { lastUsedAt: daysAgo(2), lastUsedBy: 'sts' })], true)

  await click(document.querySelector<HTMLElement>('[role="checkbox"]')!)

  expect(document.querySelector('[role="radio"][aria-checked="true"]')).toBeNull()
  expect(button('Confirm').disabled).toBe(true)
})

it('deletes nothing yet when there is still room', async () => {
  await open([inUse], false)
  expect(document.body.textContent).toContain(
    'It keeps working until the first rotation, in 30 days'
  )

  await click(document.querySelector<HTMLElement>('[role="checkbox"]')!)
  await click(button('Confirm'))

  expect(onConfirm).toHaveBeenCalledWith([{ id: inUse.id, revokeNow: false }])
})
