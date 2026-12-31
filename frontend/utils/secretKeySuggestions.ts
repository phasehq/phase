import { OrgApp, ReferenceSuggestion } from '@/utils/secretReferences'

// Key-name suggestions for the editor's key inputs, from keys the org's other apps hold.
// Everything here runs on names already decrypted in the browser.

export const MAX_KEY_SUGGESTIONS = 8

export type KeyNameEntry = {
  /** As the key input stores it: upper case */
  key: string
  /** Names of the apps that hold it */
  apps: string[]
}

/** Entries ordered by app count (most first), then name: a scan can stop at the first matches */
export type KeyNameIndex = KeyNameEntry[]

/** The key input's own normalisation, so a picked name equals a typed one */
export const normalizeKeyName = (name: string) => name.replace(/ /g, '_').toUpperCase()

/** One entry per key name across the org's apps, leaving out `currentAppId` */
export function buildKeyNameIndex(orgApps: OrgApp[], currentAppId?: string): KeyNameIndex {
  const appsByKey = new Map<string, Set<string>>()

  for (const app of orgApps) {
    if (app.id === currentAppId) continue
    for (const keys of Object.values(app.envSecretKeys)) {
      for (const name of keys) {
        const key = normalizeKeyName(name)
        if (!key) continue
        const apps = appsByKey.get(key)
        if (apps) apps.add(app.name)
        else appsByKey.set(key, new Set([app.name]))
      }
    }
  }

  return Array.from(appsByKey, ([key, apps]) => ({ key, apps: [...apps] })).sort(
    (a, b) => b.apps.length - a.apps.length || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )
}

/**
 * Names to offer for what is typed in a key input: prefix matches first, then matches elsewhere
 * in the name, each by app count. Leaves out the typed name itself and the names in `taken`.
 */
export function suggestKeyNames(
  index: KeyNameIndex,
  typed: string,
  taken: ReadonlySet<string> = new Set(),
  limit: number = MAX_KEY_SUGGESTIONS
): ReferenceSuggestion[] {
  const query = normalizeKeyName(typed)
  if (!query) return []

  const prefixed: KeyNameEntry[] = []
  const contained: KeyNameEntry[] = []

  for (const entry of index) {
    if (prefixed.length >= limit) break
    const at = entry.key.indexOf(query)
    if (at === -1 || entry.key === query || taken.has(entry.key)) continue
    if (at === 0) prefixed.push(entry)
    else if (contained.length < limit) contained.push(entry)
  }

  return [...prefixed, ...contained].slice(0, limit).map(({ key, apps }) => ({
    label: key,
    insertText: key,
    type: 'key',
    description: apps.length === 1 ? apps[0] : `${apps.length} apps`,
    closesReference: true,
  }))
}
