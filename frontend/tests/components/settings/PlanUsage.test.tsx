import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  QuotaBadge,
  SeatLegend,
  SeatMeter,
  type SeatSegment,
} from '@/components/settings/organisation/PlanUsage'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const segments: SeatSegment[] = [
  { key: 'members', label: 'Members', count: 5, color: 'bg-emerald-500', href: '/acme/members' },
  { key: 'agents', label: 'Agents', count: 3, color: 'bg-sky-500' },
]

describe('organisation usage', () => {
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

  const render = async (node: React.ReactNode) => {
    await act(async () => root.render(node))
  }

  const widths = () =>
    Array.from(container.querySelectorAll<HTMLElement>('[role="img"] > div')).map(
      (segment) => segment.style.width
    )

  test('one bar holds every kind of seat, measured against the limit', async () => {
    await render(<SeatMeter segments={segments} limit={10} />)

    expect(widths()).toEqual(['50%', '30%'])
    expect(container.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('8 of 10 used')
  })

  test('without a limit the bar shows how the seats in use divide', async () => {
    await render(<SeatMeter segments={segments} />)

    expect(widths()).toEqual(['62.5%', '37.5%'])
  })

  test('a kind with no seats draws nothing, and a bar over its limit stays full width', async () => {
    await render(
      <SeatMeter
        segments={[...segments, { key: 'none', label: 'None', count: 0, color: 'bg-violet-500' }]}
        limit={4}
      />
    )

    expect(widths()).toEqual(['62.5%', '37.5%'])
  })

  test('the legend counts each kind and the seats still free', async () => {
    await render(<SeatLegend segments={segments} limit={10} />)

    expect(container.textContent).toBe('Members5Agents3Free2')
    expect(container.querySelector('a')?.getAttribute('href')).toBe('/acme/members')
  })

  test('the legend has no free count without a limit, and none below zero', async () => {
    await render(<SeatLegend segments={segments} />)
    expect(container.textContent).not.toContain('Free')

    await render(<SeatLegend segments={segments} limit={6} />)
    expect(container.textContent).toContain('Free0')
  })

  test('the badge shows from 80% and says when the limit is reached', async () => {
    for (const [used, limit, text] of [
      [7, 10, ''],
      [8, 10, 'Almost full'],
      [10, 10, 'Limit reached'],
      [12, 10, 'Limit reached'],
      [50, null, ''],
    ] as const) {
      await render(<QuotaBadge key={`${used}-${limit}`} used={used} limit={limit} />)
      expect(container.textContent).toBe(text)
    }
  })
})
