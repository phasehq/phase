import { findStoredGitLabResource } from '@/utils/syncing/gitlab'

const stored = { resource_id: '42', resource_path: 'acme/web' }
const pathOf = (project: { path: string }) => project.path

describe('findStoredGitLabResource', () => {
  test("finds the project by its ID under the sync's own credentials, even once renamed", () => {
    const projects = [
      { id: '7', path: 'acme/web' },
      { id: '42', path: 'acme/website' },
    ]
    expect(findStoredGitLabResource(projects, stored, pathOf, true)).toBe(projects[1])
  })

  test('finds it only by its path under other credentials, whose instance has its own IDs', () => {
    const projects = [
      { id: '42', path: 'ops/infra' },
      { id: '77', path: 'acme/web' },
    ]
    expect(findStoredGitLabResource(projects, stored, pathOf, false)).toBe(projects[1])
    expect(findStoredGitLabResource([projects[0]], stored, pathOf, false)).toBeUndefined()
  })

  test('finds an older sync, stored with only its path', () => {
    const projects = [{ id: '42', path: 'acme/web' }]
    expect(findStoredGitLabResource(projects, { resource_path: 'acme/web' }, pathOf, true)).toBe(
      projects[0]
    )
  })

  test('finds nothing for a new sync', () => {
    expect(findStoredGitLabResource([{ id: undefined, path: '' }], {}, pathOf, false)).toBe(
      undefined
    )
  })
})
