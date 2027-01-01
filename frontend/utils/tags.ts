import { SecretTagType } from '@/apollo/graphql'
import { colors, plural } from '@/utils/copy'

export const TAG_NAME_MAX_LENGTH = 64

// The palette without its white, gray and black
const VIVID_COLORS = colors.slice(3)

/** A tag's color. One made without a color, as the API makes them, always gets the same one for its name */
export const tagColor = (tag: Pick<SecretTagType, 'name' | 'color'>) => {
  if (/^#[0-9a-f]{6}$/i.test(tag.color)) return tag.color
  let hash = 0
  for (const char of tag.name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  return VIVID_COLORS[hash % VIVID_COLORS.length]
}

export const randomTagColor = () => VIVID_COLORS[Math.floor(Math.random() * VIVID_COLORS.length)]

// By id: a tag renamed or recolored in the organisation's settings is still the same tag
export const isTagSame = (tag1: SecretTagType, tag2: SecretTagType) => tag1.id === tag2.id

export const areTagsAreSame = (tags1: SecretTagType[], tags2: SecretTagType[]) => {
  if (tags1.length !== tags2.length) return false

  const sortedTags1 = [...tags1].sort((a, b) => a.id.localeCompare(b.id))
  const sortedTags2 = [...tags2].sort((a, b) => a.id.localeCompare(b.id))

  return sortedTags1.every((tag, index) => isTagSame(tag, sortedTags2[index]))
}

/** A tag name as the server stores it: trimmed, with runs of whitespace collapsed */
export const cleanTagName = (name: string) => name.trim().replace(/\s+/g, ' ')

/** What is wrong with a tag name, if anything. An empty name is not an error until it is submitted */
export const tagNameError = (name: string): string | null => {
  const clean = cleanTagName(name)
  if (clean.length > TAG_NAME_MAX_LENGTH)
    return `Tag names can be up to ${TAG_NAME_MAX_LENGTH} characters long.`
  // The secrets API takes the tags to filter by as a comma-separated list
  if (clean.includes(',')) return "Tag names can't contain a comma."
  return null
}

/** Another tag that already has this name. Names differing only by letter case count as the same */
export const findTagNamed = <T extends Pick<SecretTagType, 'id' | 'name'>>(
  tags: T[],
  name: string,
  excludeId?: string
): T | undefined => {
  const wanted = cleanTagName(name).toLowerCase()
  if (!wanted) return undefined
  return tags.find((tag) => tag.id !== excludeId && tag.name.toLowerCase() === wanted)
}

/** Ids of tags that share their name, ignoring letter case, with another tag */
export const duplicateNameTagIds = (tags: Pick<SecretTagType, 'id' | 'name'>[]): Set<string> => {
  const byName = new Map<string, string[]>()
  for (const tag of tags) {
    const key = tag.name.toLowerCase()
    byName.set(key, [...(byName.get(key) ?? []), tag.id])
  }
  return new Set([...byName.values()].filter((ids) => ids.length > 1).flat())
}

/** Where a tag is in use, such as "3 secrets in 2 apps" */
export const tagUsage = (tag: Pick<SecretTagType, 'secretCount' | 'appCount'>): string | null => {
  const secrets = tag.secretCount ?? 0
  if (secrets === 0) return null
  return `${plural(secrets, 'secret')} in ${plural(tag.appCount ?? 0, 'app')}`
}

export type TagSortKey = 'name' | 'usage' | 'created'
export type TagSort = { key: TagSortKey; ascending: boolean }

export const sortTags = <T extends Pick<SecretTagType, 'name' | 'secretCount' | 'createdAt'>>(
  tags: T[],
  { key, ascending }: TagSort
): T[] => {
  const byName = (a: T, b: T) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  const compare = (a: T, b: T) => {
    if (key === 'usage') return (a.secretCount ?? 0) - (b.secretCount ?? 0)
    if (key === 'created')
      return new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime()
    return byName(a, b)
  }
  // Ties fall back to the name, in the same order whichever way the column is sorted
  return [...tags].sort((a, b) => (ascending ? compare(a, b) : compare(b, a)) || byName(a, b))
}
