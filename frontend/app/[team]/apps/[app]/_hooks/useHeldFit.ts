import { useRef } from 'react'
import { GridShape } from '../_components/gridShape'

/** What the key column's width is fitted to (`gridLayout`'s inputs that come from the rows) */
export type KeyFit = Pick<
  GridShape,
  'longestKeyChars' | 'longestFolderChars' | 'maxRowDepth' | 'maxTagCount' | 'maxRowNumber'
>

const widest = (a: KeyFit, b: KeyFit): KeyFit => ({
  longestKeyChars: Math.max(a.longestKeyChars, b.longestKeyChars),
  longestFolderChars: Math.max(a.longestFolderChars, b.longestFolderChars),
  maxRowDepth: Math.max(a.maxRowDepth, b.maxRowDepth),
  maxTagCount: Math.max(a.maxTagCount, b.maxTagCount),
  maxRowNumber: Math.max(a.maxRowNumber, b.maxRowNumber),
})

/**
 * The key column's fit, held while not every row is in to count: an env that is still decrypting
 * has rows to come. Until `complete`, the fit is no narrower than it last was in `scope` (an app's
 * folder), nor than `seed` (the last visit's) before a complete one has been counted there.
 */
export const useHeldFit = (
  fit: KeyFit,
  complete: boolean,
  scope: string,
  seed?: KeyFit | null
): KeyFit => {
  const lastRef = useRef<{ scope: string; fit: KeyFit; counted: boolean } | null>(null)
  const last = lastRef.current?.scope === scope ? lastRef.current : null
  let held = fit
  if (!complete) {
    if (last) held = widest(held, last.fit)
    if (seed && !last?.counted) held = widest(held, seed)
  }
  lastRef.current = { scope, fit: held, counted: complete || Boolean(last?.counted) }
  return held
}
