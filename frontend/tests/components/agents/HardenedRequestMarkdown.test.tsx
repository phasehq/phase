import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { HardenedRequestMarkdown } from '@/components/agents/HardenedRequestMarkdown'
import { translatePage } from '@/tests/helpers/pageTranslation'

// jest can't load react-markdown (an ES module); this builds the same keyed elements
jest.mock('react-markdown', () => {
  const { Fragment, jsx, jsxs } = jest.requireActual('react/jsx-runtime')
  const Markdown = ({ children, components = {} }: any) => {
    const build = (tag: string, props: object, key: string, kids: unknown[]) =>
      kids.length > 1
        ? jsxs(components[tag] ?? tag, { ...props, children: kids }, key)
        : jsx(components[tag] ?? tag, kids.length ? { ...props, children: kids[0] } : props, key)
    const paragraphs = String(children)
      .split(/\n{2,}/)
      .map((block, index) => {
        const counts = { a: 0, img: 0 }
        const kids = block
          .split(/(!?\[[^\]]*\]\([^)]*\))/)
          .filter(Boolean)
          .map((part) => {
            const [, image, label, target] = part.match(/^(!?)\[([^\]]*)\]\(([^)]*)\)$/) ?? []
            if (target === undefined) return part
            return image
              ? build('img', { alt: label, src: target }, `img-${counts.img++}`, [])
              : build('a', { href: target }, `a-${counts.a++}`, [label])
          })
        return build('p', {}, `p-${index}`, kids)
      })
    return jsxs(Fragment, { children: paragraphs })
  }
  return { __esModule: true, default: Markdown }
})
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

describe('HardenedRequestMarkdown', () => {
  let container: HTMLDivElement
  let root: Root

  const show = (text: string) =>
    act(async () => root.render(<HardenedRequestMarkdown text={text} />))

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  // Translation replaces the text after a link or an image, which a remade one then can't go in before
  test.each([
    [
      'a link',
      'See [the runbook](https://example.com/runbook) before deploying.',
      'See the runbook (https://example.com/runbook) before deploying.',
    ],
    [
      'a bare link',
      'See [https://example.com/runbook](https://example.com/runbook) before deploying.',
      'See https://example.com/runbook before deploying.',
    ],
    [
      'an image',
      'The ![flow diagram](https://example.com/flow.png) shows each step.',
      'The Image omitted: flow diagram shows each step.',
    ],
    [
      'an unnamed image',
      'The ![](https://example.com/flow.png) shows each step.',
      'The Image omitted shows each step.',
    ],
  ])('redraws a note with %s on a page the browser has translated', async (_name, text, shown) => {
    await show(text)
    expect(container.textContent).toBe(shown)
    expect(container.querySelector('a, img')).toBeNull()

    translatePage(document.body)
    const translated = container.textContent
    await show(text)

    expect(container.textContent).toBe(translated)
  })

  // Translation replaces the note's text nodes, which React then can't remove as the note changes
  test('shows a changed note on a page the browser has translated', async () => {
    await show('Read [the runbook](https://example.com/runbook)')

    translatePage(document.body)
    await show('Deploy from the release branch.')

    expect(container.textContent).toBe('Deploy from the release branch.')
  })
})
