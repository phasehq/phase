import { colors } from '@/utils/copy'
import {
  areTagsAreSame,
  cleanTagName,
  duplicateNameTagIds,
  findTagNamed,
  randomTagColor,
  sortTags,
  tagColor,
  tagNameError,
  tagUsage,
} from '@/utils/tags'

const tag = (id: string, name: string, secretCount = 0, createdAt = '2026-01-01T00:00:00Z') => ({
  id,
  name,
  color: '#888888',
  secretCount,
  appCount: secretCount ? 1 : 0,
  createdAt,
})

describe('areTagsAreSame', () => {
  it('compares the tags by id, in any order', () => {
    expect(areTagsAreSame([tag('1', 'a'), tag('2', 'b')], [tag('2', 'b'), tag('1', 'a')])).toBe(
      true
    )
    expect(areTagsAreSame([tag('1', 'a')], [tag('2', 'a')])).toBe(false)
    expect(areTagsAreSame([tag('1', 'a')], [tag('1', 'a'), tag('2', 'b')])).toBe(false)
  })

  it('takes a renamed or recolored tag for the same tag', () => {
    expect(areTagsAreSame([tag('1', 'db')], [{ ...tag('1', 'database'), color: '#000000' }])).toBe(
      true
    )
  })
})

describe('tagColor', () => {
  it("is the tag's own color", () => {
    expect(tagColor({ name: 'database', color: '#3B82F6' })).toBe('#3B82F6')
  })

  it('is the same palette color every time for a tag made without one', () => {
    const auto = tagColor({ name: 'ci', color: '' })
    expect(colors).toContain(auto)
    expect(tagColor({ name: 'ci', color: '' })).toBe(auto)
    expect(tagColor({ name: 'ci', color: 'not-a-color' })).toBe(auto)
  })

  it('never falls back to the white, gray or black of the palette', () => {
    const autos = Array.from({ length: 200 }, (_, i) => tagColor({ name: `tag-${i}`, color: '' }))
    expect(autos.every((color) => colors.slice(3).includes(color))).toBe(true)
    expect(new Set(autos).size).toBeGreaterThan(5)
  })
})

describe('randomTagColor', () => {
  it('picks from the palette without its white, gray and black', () => {
    for (let i = 0; i < 50; i++) expect(colors.slice(3)).toContain(randomTagColor())
  })
})

describe('cleanTagName', () => {
  it('trims the name and collapses runs of whitespace, as the server does', () => {
    expect(cleanTagName('  payment \t gateway\n')).toBe('payment gateway')
    expect(cleanTagName('   ')).toBe('')
  })
})

describe('tagNameError', () => {
  it('accepts a name of up to 64 characters, and an empty one until it is submitted', () => {
    expect(tagNameError('database')).toBeNull()
    expect(tagNameError('t'.repeat(64))).toBeNull()
    expect(tagNameError('')).toBeNull()
  })

  it('refuses a name that is too long or holds a comma', () => {
    expect(tagNameError('t'.repeat(65))).toMatch(/64 characters/)
    expect(tagNameError('api,web')).toMatch(/comma/)
  })
})

describe('findTagNamed', () => {
  const tags = [tag('1', 'Database'), tag('2', 'api')]

  it('finds another tag with the same name in any letter case', () => {
    expect(findTagNamed(tags, ' database ')?.id).toBe('1')
    expect(findTagNamed(tags, 'API')?.id).toBe('2')
    expect(findTagNamed(tags, 'web')).toBeUndefined()
    expect(findTagNamed(tags, '  ')).toBeUndefined()
  })

  it('leaves out the tag being renamed, so its own name can be recased', () => {
    expect(findTagNamed(tags, 'DATABASE', '1')).toBeUndefined()
    expect(findTagNamed(tags, 'api', '1')?.id).toBe('2')
  })
})

describe('duplicateNameTagIds', () => {
  it('holds every tag whose name another tag has in any letter case', () => {
    const ids = duplicateNameTagIds([
      tag('1', 'Database'),
      tag('2', 'database'),
      tag('3', 'api'),
      tag('4', 'DATABASE'),
    ])
    expect([...ids].sort()).toEqual(['1', '2', '4'])
    expect(duplicateNameTagIds([tag('1', 'a'), tag('2', 'b')]).size).toBe(0)
  })
})

describe('tagUsage', () => {
  it('counts the secrets and their apps, or is null for a tag not in use', () => {
    expect(tagUsage({ secretCount: 1, appCount: 1 })).toBe('1 secret in 1 app')
    expect(tagUsage({ secretCount: 12, appCount: 3 })).toBe('12 secrets in 3 apps')
    expect(tagUsage({ secretCount: 0, appCount: 0 })).toBeNull()
    expect(tagUsage({})).toBeNull()
  })
})

describe('sortTags', () => {
  const tags = [
    tag('1', 'web', 2, '2026-03-01T00:00:00Z'),
    tag('2', 'API', 0, '2026-01-01T00:00:00Z'),
    tag('3', 'database', 2, '2026-02-01T00:00:00Z'),
  ]
  const names = (key: 'name' | 'usage' | 'created', ascending: boolean) =>
    sortTags(tags, { key, ascending }).map(({ name }) => name)

  it('sorts by name without regard to letter case', () => {
    expect(names('name', true)).toEqual(['API', 'database', 'web'])
    expect(names('name', false)).toEqual(['web', 'database', 'API'])
  })

  it('sorts by usage, with ties in name order either way', () => {
    expect(names('usage', true)).toEqual(['API', 'database', 'web'])
    expect(names('usage', false)).toEqual(['database', 'web', 'API'])
  })

  it('sorts by when the tag was created', () => {
    expect(names('created', true)).toEqual(['API', 'database', 'web'])
    expect(names('created', false)).toEqual(['web', 'database', 'API'])
  })

  it('leaves the list it was given as it is', () => {
    names('name', true)
    expect(tags.map(({ id }) => id)).toEqual(['1', '2', '3'])
  })
})
