import clsx from 'clsx'
import { ClipboardEvent, Fragment, ReactNode } from 'react'

/**
 * Markdown shown as it is written, with its marks tinted: what a person copies is exactly what
 * they read. Nothing is rendered, so a link is text and not something to click.
 *
 * It knows the few marks a short prompt uses: a heading, a list marker, bold, inline code and a
 * bare link. Anything else is plain text.
 *
 * Each line is its own block, so that a wrapped list line can hang under its text. A browser
 * copying a selection adds a line break for every block on top of the one the text has, which
 * would double the spacing, so a selection made inside is copied from the text itself.
 */

const copySelection = (event: ClipboardEvent<HTMLPreElement>) => {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return
  const within = (node: Node | null) => !!node && event.currentTarget.contains(node)
  if (!within(selection.anchorNode) || !within(selection.focusNode)) return
  event.clipboardData.setData('text/plain', selection.getRangeAt(0).toString())
  event.preventDefault()
}

const MARK = 'text-neutral-400 dark:text-neutral-500'
const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|https?:\/\/[^\s`)]+)/g

const inline = (text: string): ReactNode[] =>
  text.split(INLINE).map((part, index) => {
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`'))
      return (
        <Fragment key={index}>
          <span className={MARK}>`</span>
          <span className="text-emerald-800 dark:text-emerald-300">{part.slice(1, -1)}</span>
          <span className={MARK}>`</span>
        </Fragment>
      )
    if (part.length > 4 && part.startsWith('**') && part.endsWith('**'))
      return (
        <Fragment key={index}>
          <span className={MARK}>**</span>
          <span className="font-semibold text-zinc-950 dark:text-white">{part.slice(2, -2)}</span>
          <span className={MARK}>**</span>
        </Fragment>
      )
    if (/^https?:\/\//.test(part))
      return (
        <span key={index} className="text-sky-700 dark:text-sky-300">
          {part}
        </span>
      )
    return <Fragment key={index}>{part}</Fragment>
  })

/** One line's tinted text, and how far a wrapped line hangs in so it sits under its own text. */
const line = (text: string): { content: ReactNode; hang: number } => {
  const heading = /^(#{1,6} )(.*)$/.exec(text)
  if (heading)
    return {
      hang: 0,
      content: (
        <>
          <span className={MARK}>{heading[1]}</span>
          <span className="font-semibold text-zinc-950 dark:text-white">{heading[2]}</span>
        </>
      ),
    }
  const item = /^(\s*)(\d+\.|[-*])( )(.*)$/.exec(text)
  if (item)
    return {
      hang: item[1].length + item[2].length + item[3].length,
      content: (
        <>
          {item[1]}
          <span className="text-emerald-700 dark:text-emerald-400">{item[2]}</span>
          {item[3]}
          {inline(item[4])}
        </>
      ),
    }
  return { hang: 0, content: inline(text) }
}

export function MarkdownSource({ source, className }: { source: string; className?: string }) {
  const lines = source.split('\n')
  return (
    <pre
      onCopy={copySelection}
      className={clsx(
        'whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-zinc-700 dark:text-zinc-300',
        className
      )}
    >
      {lines.map((text, index) => {
        const { content, hang } = line(text)
        return (
          <span
            key={index}
            className="block"
            style={hang ? { paddingLeft: `${hang}ch`, textIndent: `-${hang}ch` } : undefined}
          >
            {content}
            {index < lines.length - 1 ? '\n' : null}
          </span>
        )
      })}
    </pre>
  )
}
