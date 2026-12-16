'use client'

import ReactMarkdown, { type Components } from 'react-markdown'

// Built once: an override that is a new function on each render remounts every link and image
const components: Components = {
  a: ({ children, href }) => (
    <span className="font-medium underline decoration-dotted break-all">
      {children}
      {href && href !== String(children) ? ` (${href})` : ''}
    </span>
  ),
  img: ({ alt }) => (
    <span className="rounded bg-neutral-500/10 px-1.5 py-0.5 text-xs text-neutral-500">
      Image omitted{alt ? `: ${alt}` : ''}
    </span>
  ),
}

/**
 * Agent-supplied Markdown is untrusted. Raw HTML is not run, and links and images are
 * replaced so a request cannot trigger navigation, tracking or external fetches.
 */
export function HardenedRequestMarkdown({ text }: { text: string }) {
  return (
    // Keyed by the text, so a change draws the document afresh and diffs no text node in place
    <div
      key={text}
      className="prose prose-sm dark:prose-invert max-w-none break-words prose-pre:overflow-x-auto prose-a:text-inherit"
    >
      <ReactMarkdown skipHtml components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
}
