import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AgentTime, agentCardSurface, humanizeAgentValue } from '@/components/agents/AgentUI'
import { translatePage } from '@/tests/helpers/pageTranslation'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('humanizeAgentValue', () => {
  test('uses the user-facing App secrets name for App-backed credentials', () => {
    expect(humanizeAgentValue('APP_SECRET')).toBe('App secrets')
    expect(humanizeAgentValue('app_secret')).toBe('App secrets')
  })

  test('keeps brand and acronym spellings', () => {
    expect(humanizeAgentValue('aws')).toBe('AWS')
    expect(humanizeAgentValue('AWS_ASSUME_ROLE')).toBe('AWS Assume Role')
    expect(humanizeAgentValue('postgres')).toBe('PostgreSQL')
    expect(humanizeAgentValue('aws_sigv4')).toBe('AWS SigV4')
    expect(humanizeAgentValue('pg_query')).toBe('PostgreSQL Query')
  })

  test('continues to humanize other enum values', () => {
    expect(humanizeAgentValue('REQUEST_APPROVAL')).toBe('Request Approval')
    expect(humanizeAgentValue(null)).toBe('Unknown')
  })

  // An event type, a provider or a decision is whatever was sent.
  test('a value named after something every object has reads as that word', () => {
    expect(humanizeAgentValue('constructor')).toBe('Constructor')
    expect(humanizeAgentValue('CONSTRUCTOR_ERROR')).toBe('Constructor Error')
    expect(humanizeAgentValue('__proto__').trim()).toBe('Proto')
  })
})

describe('agentCardSurface', () => {
  test('opaque, it has one fill per theme and never two', () => {
    const opaque = agentCardSurface(false, { opaque: true }).split(' ')
    expect(opaque.filter((name) => name.includes('bg-'))).toHaveLength(2)
  })
})

describe('AgentTime', () => {
  let container: HTMLDivElement
  let root: Root

  const show = (value: string | null) =>
    act(async () => root.render(createElement(AgentTime, { value })))

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  // Translation replaces the fallback's text node, which React then can't remove when a time arrives
  test.each([
    ['Never', null],
    ['Unknown', 'not a date'],
  ])('swaps %s for a time on a page the browser has translated', async (fallback, value) => {
    await show(value)
    expect(container.textContent).toBe(fallback)

    translatePage(document.body)
    await show('2026-11-14T09:00:00Z')

    expect(container.querySelector('time')?.getAttribute('datetime')).toBe(
      '2026-11-14T09:00:00.000Z'
    )
    expect(container.textContent).not.toContain(fallback)
  })
})
