import { useContext, useMemo, useRef, useState } from 'react'
import { useQuery } from '@apollo/client'
import clsx from 'clsx'
import { FaChevronDown, FaChevronUp, FaSearch, FaTags, FaTimesCircle } from 'react-icons/fa'
import { SecretTagType } from '@/apollo/graphql'
import { Tag } from '@/components/environments/Tag'
import { SettingsSection } from '@/components/settings/SettingsSection'
import { organisationContext } from '@/contexts/organisationContext'
import { GetSecretTagsWithUsage } from '@/graphql/queries/secrets/getSecretTagsWithUsage.gql'
import { userHasPermission } from '@/utils/access/permissions'
import { plural } from '@/utils/copy'
import { TagSort, TagSortKey, duplicateNameTagIds, sortTags, tagUsage } from '@/utils/tags'
import { relativeTimeFromDates } from '@/utils/time'
import { CreateTagDialog } from './CreateTagDialog'
import { DeleteTagDialog } from './DeleteTagDialog'
import { EditTagDialog } from './EditTagDialog'
import { MergeTagDialog, MergeTagDialogHandle } from './MergeTagDialog'

const SortableHeader = (props: {
  label: string
  sortKey: TagSortKey
  sort: TagSort
  setSort: (sort: TagSort) => void
}) => {
  const { label, sortKey, sort, setSort } = props
  const active = sort.key === sortKey
  const Chevron = active && !sort.ascending ? FaChevronDown : FaChevronUp

  return (
    <th
      scope="col"
      className="px-4 py-3 font-medium"
      aria-sort={active ? (sort.ascending ? 'ascending' : 'descending') : undefined}
    >
      <button
        type="button"
        className="group/sort flex items-center gap-1 uppercase tracking-wider"
        onClick={() => setSort({ key: sortKey, ascending: active ? !sort.ascending : true })}
      >
        {label}
        <Chevron
          className={clsx(
            'text-3xs transition-opacity ease',
            active ? 'opacity-100' : 'opacity-0 group-hover/sort:opacity-50'
          )}
        />
      </button>
    </th>
  )
}

const TagRow = (props: {
  tag: SecretTagType
  tags: SecretTagType[]
  orgId: string
  sharesName: boolean
  canUpdate: boolean
  canDelete: boolean
}) => {
  const { tag, tags, orgId, sharesName, canUpdate, canDelete } = props
  const mergeRef = useRef<MergeTagDialogHandle>(null)
  const canMerge = canUpdate && canDelete
  const usage = tagUsage(tag)

  return (
    <tr className="group align-middle hover:bg-neutral-500/[0.035]">
      <td className="px-4 py-2.5">
        <div className="flex items-center gap-2">
          <Tag tag={tag} />
          {sharesName && (
            <span
              className="inline-flex items-center whitespace-nowrap rounded-full bg-amber-500/10 px-2 py-0.5 text-2xs font-medium text-amber-700 dark:text-amber-400"
              title="Another tag has this name. Names that differ only by letter case are treated as the same, so merge these tags to avoid mixing them up."
            >
              Duplicate name
            </span>
          )}
        </div>
      </td>
      <td className="whitespace-nowrap px-4 py-2.5 text-xs text-neutral-600 dark:text-neutral-400">
        {usage ?? <span className="text-neutral-500">Not in use</span>}
      </td>
      <td className="whitespace-nowrap px-4 py-2.5 text-xs text-neutral-600 dark:text-neutral-400">
        {tag.createdAt ? relativeTimeFromDates(new Date(tag.createdAt)) : '-'}
      </td>
      <td className="px-4 py-2.5">
        {/* Shown on hover or keyboard focus; always shown where there is no hover, as on touch */}
        <div className="flex items-center justify-end gap-2 transition ease [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:has-[:focus-visible]:opacity-100">
          {canUpdate && (
            <EditTagDialog
              tag={tag}
              tags={tags}
              orgId={orgId}
              onMergeInto={canMerge ? (target) => mergeRef.current?.open(target) : undefined}
            />
          )}
          {canMerge && <MergeTagDialog ref={mergeRef} tag={tag} tags={tags} orgId={orgId} />}
          {canDelete && <DeleteTagDialog tag={tag} orgId={orgId} />}
        </div>
      </td>
    </tr>
  )
}

/** The organisation's tags: where each is used, and the means to rename, recolor, merge and delete them */
export const TagManager = () => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const orgId = organisation?.id

  const [searchQuery, setSearchQuery] = useState('')
  const [sort, setSort] = useState<TagSort>({ key: 'name', ascending: true })

  const { data, loading } = useQuery(GetSecretTagsWithUsage, {
    variables: { orgId },
    skip: !orgId,
    fetchPolicy: 'cache-and-network',
  })

  const tags = useMemo(() => (data?.secretTags ?? []) as SecretTagType[], [data])
  const sharedNames = useMemo(() => duplicateNameTagIds(tags), [tags])
  const visibleTags = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    const matching = query ? tags.filter(({ name }) => name.toLowerCase().includes(query)) : tags
    return sortTags(matching, sort)
  }, [tags, searchQuery, sort])

  if (!organisation || !orgId) return null

  const permissions = organisation.role?.permissions
  const canUpdate = userHasPermission(permissions, 'Tags', 'update')
  const canDelete = userHasPermission(permissions, 'Tags', 'delete')
  const loaded = !loading || !!data

  return (
    <SettingsSection
      id="tags"
      title="Tags"
      description={
        <>
          <p>
            Tags group secrets across every app and environment, and can be used to filter secrets
            in the Console, CLI and API.
          </p>
          {!canUpdate && !canDelete && (
            <p>Your role can create tags, but not rename, merge or delete them.</p>
          )}
        </>
      }
      // With no tags yet, the empty state holds this instead
      action={tags.length > 0 && <CreateTagDialog orgId={orgId} tags={tags} />}
    >
      {!loaded ? (
        <div
          role="status"
          aria-label="Loading"
          className="divide-y divide-neutral-500/20 rounded-xl border border-neutral-500/20"
        >
          {[...Array(4)].map((_, index) => (
            <div key={index} className="flex items-center gap-6 px-4 py-3">
              <div className="h-5 w-24 animate-pulse rounded-full bg-neutral-500/10" />
              <div className="h-3 w-32 animate-pulse rounded-md bg-neutral-500/10" />
            </div>
          ))}
        </div>
      ) : tags.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-neutral-500/30 px-4 py-10 text-center">
          <FaTags aria-hidden className="text-3xl text-neutral-300 dark:text-neutral-700" />
          <div>
            <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">No tags yet</p>
            <p className="mt-1 text-xs text-neutral-500">
              Create a tag, then add it to secrets from the secrets editor.
            </p>
          </div>
          <CreateTagDialog orgId={orgId} tags={tags} />
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            {/* The same search box as the Agents and Apps lists. */}
            <div className="relative flex w-full max-w-sm items-center rounded-md bg-zinc-100 px-2 dark:bg-zinc-800">
              <FaSearch aria-hidden className="text-neutral-500" />
              <input
                aria-label="Search tags"
                placeholder="Search tags"
                className="custom w-full bg-transparent placeholder:text-neutral-500"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearchQuery('')}
                className={clsx(
                  'text-neutral-500 transition-opacity',
                  searchQuery ? 'opacity-100' : 'pointer-events-none opacity-0'
                )}
              >
                <FaTimesCircle />
              </button>
            </div>
            <p className="text-xs text-neutral-500" aria-live="polite">
              {plural(visibleTags.length, 'tag')}
            </p>
          </div>

          {visibleTags.length === 0 ? (
            <div className="rounded-xl border border-dashed border-neutral-500/30 px-4 py-10 text-center">
              <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                No tags match &quot;{searchQuery.trim()}&quot;
              </p>
              <p className="mt-1 text-xs text-neutral-500">Try another name.</p>
            </div>
          ) : (
            // Relative, or its sr-only text widens the whole page on phones
            <div className="relative overflow-x-auto rounded-xl border border-neutral-500/20">
              <table className="w-full min-w-[640px] divide-y divide-neutral-500/20 text-sm">
                <caption className="sr-only">Tags of this organisation</caption>
                <thead className="bg-neutral-500/5 text-left text-2xs uppercase tracking-wider text-neutral-500">
                  <tr>
                    <SortableHeader label="Tag" sortKey="name" sort={sort} setSort={setSort} />
                    <SortableHeader label="Used by" sortKey="usage" sort={sort} setSort={setSort} />
                    <SortableHeader
                      label="Created"
                      sortKey="created"
                      sort={sort}
                      setSort={setSort}
                    />
                    <th scope="col" className="px-4 py-3 text-right font-medium">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-500/20">
                  {visibleTags.map((tag) => (
                    <TagRow
                      key={tag.id}
                      tag={tag}
                      tags={tags}
                      orgId={orgId}
                      sharesName={sharedNames.has(tag.id)}
                      canUpdate={canUpdate}
                      canDelete={canDelete}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </SettingsSection>
  )
}
