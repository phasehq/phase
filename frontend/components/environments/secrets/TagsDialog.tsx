import { EnvironmentType, SecretTagType } from '@/apollo/graphql'
import { useLazyQuery, useMutation } from '@apollo/client'
import clsx from 'clsx'
import { KeyboardEvent, useContext, useState, useRef } from 'react'
import Link from 'next/link'
import { FaCheck, FaExternalLinkAlt, FaPlus, FaSearch, FaTags } from 'react-icons/fa'
import { FaCircle } from 'react-icons/fa6'
import { Tag } from '../Tag'
import { GetSecretTags } from '@/graphql/queries/secrets/getSecretTags.gql'
import { CreateNewSecretTag } from '@/graphql/mutations/environments/createSecretTag.gql'
import { Button, ButtonSize } from '../../common/Button'
import { ColorPicker } from '../../common/ColorPicker'
import GenericDialog from '@/components/common/GenericDialog'
import { organisationContext } from '@/contexts/organisationContext'
import { EnvChip, EnvLabel } from './EnvLabel'
import { LabelFrom, iconBoxClass, labelClass } from './menuLabels'
import {
  TAG_NAME_MAX_LENGTH,
  areTagsAreSame,
  cleanTagName,
  findTagNamed,
  randomTagColor,
  tagColor,
  tagNameError,
} from '@/utils/tags'
import { envScope, keptOwn, listNames } from '@/utils/copy'
import { tagsAcross } from '@/utils/appSecrets'

/**
 * The organisation's tags as a checklist under a search box. A name that no tag has can be made
 * into one there, which is then picked
 */
const TagChecklist = (props: {
  orgId: string
  tags: SecretTagType[]
  loading: boolean
  picked: SecretTagType[]
  /** Tags picked when the dialog opened: listed first, so they stay put while toggled */
  pickedAtOpen: string[]
  onToggle: (tag: SecretTagType) => void
  onCreated: (tag: SecretTagType) => void
}) => {
  const { orgId, tags, loading, picked, pickedAtOpen, onToggle, onCreated } = props

  const [search, setSearch] = useState('')
  const [color, setColor] = useState(randomTagColor)
  const [createSecretTag, { loading: creating }] = useMutation(CreateNewSecretTag)

  const name = cleanTagName(search)
  const nameError = tagNameError(search)
  const canCreate = !!name && !findTagNamed(tags, name)

  const matching = name
    ? tags.filter((tag) => tag.name.toLowerCase().includes(name.toLowerCase()))
    : tags
  // As tall as the full list, up to six rows: a search doesn't make the centered dialog jump
  const listHeight = `${Math.min(Math.ceil(tags.length / 2), 6) * 2.125 + 0.5}rem`
  const listed = [
    ...matching.filter(({ id }) => pickedAtOpen.includes(id)),
    ...matching.filter(({ id }) => !pickedAtOpen.includes(id)),
  ]

  const handleCreate = async () => {
    try {
      const { data } = await createSecretTag({
        variables: { orgId, name, color },
        refetchQueries: [{ query: GetSecretTags, variables: { orgId } }],
        awaitRefetchQueries: true,
      })
      const created = data?.createSecretTag?.tag
      if (created) onCreated(created)
      setSearch('')
      setColor(randomTagColor())
    } catch {
      // The Apollo error link shows what went wrong; the name stays to be corrected
    }
  }

  // Enter acts on the search when it can mean one thing only
  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    if (listed.length === 1) onToggle(listed[0])
    else if (listed.length === 0 && canCreate && !nameError && !creating) handleCreate()
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 rounded-md bg-zinc-100 px-2 ring-1 ring-inset ring-neutral-500/40 focus-within:ring-emerald-500 dark:bg-zinc-800">
        <FaSearch aria-hidden className="shrink-0 text-xs text-neutral-500" />
        <input
          aria-label="Search or create a tag"
          placeholder="Search or create a tag"
          className="custom w-full bg-transparent text-sm placeholder:text-neutral-500"
          value={search}
          maxLength={TAG_NAME_MAX_LENGTH}
          autoComplete="off"
          autoFocus
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={handleKeyDown}
        />
      </div>

      <div
        className="flex flex-col rounded-lg ring-1 ring-inset ring-neutral-500/20"
        style={{ minHeight: listHeight }}
      >
        {loading && tags.length === 0 ? (
          <div className="grid gap-1 p-2 sm:grid-cols-2" aria-busy>
            {[...Array(4)].map((_, index) => (
              <div key={index} className="h-7 animate-pulse rounded-md bg-neutral-500/10" />
            ))}
          </div>
        ) : listed.length > 0 ? (
          <div className="grid max-h-56 content-start gap-0.5 overflow-y-auto p-1 sm:grid-cols-2">
            {listed.map((tag) => {
              const isPicked = picked.some(({ id }) => id === tag.id)
              return (
                <button
                  key={tag.id}
                  type="button"
                  role="checkbox"
                  aria-checked={isPicked}
                  onClick={() => onToggle(tag)}
                  className="group flex min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition ease hover:bg-neutral-500/10 focus:outline-none focus-visible:bg-neutral-500/10"
                >
                  <span
                    aria-hidden
                    className={clsx(
                      'flex size-4 shrink-0 items-center justify-center rounded-full ring-1 ring-inset transition ease',
                      isPicked
                        ? 'bg-emerald-500 ring-emerald-500 dark:bg-emerald-400/20 dark:ring-emerald-400/20'
                        : 'bg-zinc-100 ring-neutral-500/40 group-hover:ring-neutral-500/60 dark:bg-zinc-800'
                    )}
                  >
                    {isPicked && (
                      <FaCheck className="text-[8px] text-white dark:text-emerald-400" />
                    )}
                  </span>
                  <Tag tag={tag} />
                </button>
              )
            })}
          </div>
        ) : (
          <p className="flex flex-1 items-center justify-center px-3 py-4 text-center text-xs text-neutral-500">
            {tags.length === 0
              ? 'No tags yet. Type a name above to create the first one.'
              : `No tags match "${name}"`}
          </p>
        )}

        {canCreate && (
          <div
            className={clsx(
              'mt-auto flex items-center gap-2.5 p-2',
              listed.length > 0 && 'border-t border-neutral-500/20'
            )}
          >
            <div className="leading-[0]" title="Tag color">
              <ColorPicker color={color} setColor={setColor} />
            </div>
            <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-neutral-500">
              {nameError ?? (
                <>
                  <span className="shrink-0">New tag</span>
                  <Tag tag={{ name, color }} />
                </>
              )}
            </div>
            <Button
              variant="primary"
              icon={FaPlus}
              isLoading={creating}
              disabled={!!nameError}
              onClick={handleCreate}
            >
              Create tag
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

/** One env's tags on a secret */
export type EnvTags = { env: Partial<EnvironmentType>; tags: SecretTagType[] }

/**
 * A secret's tags in one env, or in several. Each env has its own: where they agree one checklist
 * edits them all. Where they differ each tag shows, read-only, with the envs that have it, and one
 * set can replace them all, starting from the tags every env has
 */
export const TagsDialog = (props: {
  secretName: string
  values: EnvTags[]
  /** The envs whose tags changed, each with its new tags */
  onChange: (byEnv: Record<string, SecretTagType[]>) => void
  disabled?: boolean
  /** Envs holding the secret that aren't among `values`: they keep their tags */
  keptEnvNames?: string[]
  /** Breakpoint from which the button shows its text label */
  labelFrom?: LabelFrom
  size?: ButtonSize
}) => {
  const {
    secretName,
    values,
    onChange,
    disabled,
    keptEnvNames = [],
    labelFrom = '2xl',
    size,
  } = props

  const { activeOrganisation: organisation } = useContext(organisationContext)
  const orgId = organisation?.id

  const dialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)

  const [getOrgTags, { data: orgTags, loading: tagsLoading }] = useLazyQuery(GetSecretTags)

  const single = values.length === 1
  const across = tagsAcross(values.map(({ env, tags }) => ({ envId: env.id!, tags })))
  const onEvery = across.filter(({ envIds }) => envIds.length === values.length)
  const agree = onEvery.length === across.length
  const untagged = values.filter(({ tags }) => tags.length === 0)
  const namesOf = (envIds: string[]) =>
    listNames(values.filter(({ env }) => envIds.includes(env.id!)).map(({ env }) => env.name!))

  // Taken from the values each time the dialog opens: they may have changed since it last did
  const [mode, setMode] = useState<'edit' | 'summary' | 'replace'>('edit')
  const [picked, setPicked] = useState<SecretTagType[]>([])
  const [pickedAtOpen, setPickedAtOpen] = useState<string[]>([])

  // Where they differ, one set for all starts from the tags every env has
  const startingTags = () => onEvery.map(({ tag }) => tag)

  const handleOpen = () => {
    getOrgTags({ variables: { orgId } })
    setMode(agree ? 'edit' : 'summary')
    setPicked(startingTags())
    setPickedAtOpen(startingTags().map(({ id }) => id))
  }

  const togglePicked = (tag: SecretTagType) =>
    setPicked((prev) =>
      prev.some(({ id }) => id === tag.id) ? prev.filter(({ id }) => id !== tag.id) : [...prev, tag]
    )

  const applyPicked = () => {
    const changed: Record<string, SecretTagType[]> = {}
    for (const { env, tags } of values) {
      if (!areTagsAreSame(tags, picked)) changed[env.id!] = picked
    }
    if (Object.keys(changed).length > 0) onChange(changed)
  }

  // Tags that agree apply as the dialog closes; replacing tags that differ takes Save
  const handleClose = () => {
    if (mode === 'edit') applyPicked()
  }

  const handleSave = () => {
    applyPicked()
    dialogRef.current?.closeModal()
  }

  const handleCancel = () => {
    setMode('summary')
    setPicked(startingTags())
  }

  if (!orgId) return null

  const scope = envScope(
    values.map(({ env }) => env.name!),
    keptEnvNames.length > 0
  )
  const kept = keptOwn(keptEnvNames)

  const chips = (of: EnvTags[]) => of.map(({ env }) => <EnvChip key={env.id} env={env} />)

  // Every env, all but a few of many, or the few
  const holdersOf = (envIds: string[]) => {
    if (envIds.length === values.length) {
      return (
        <span className="text-2xs text-neutral-500">
          Every environment{keptEnvNames.length > 0 && ' shown'}
        </span>
      )
    }
    const missing = values.filter(({ env }) => !envIds.includes(env.id!))
    if (values.length > 4 && missing.length < envIds.length) {
      return (
        <>
          <span className="text-3xs text-neutral-500">All but</span>
          {chips(missing)}
        </>
      )
    }
    return chips(values.filter(({ env }) => envIds.includes(env.id!)))
  }

  return (
    <GenericDialog
      ref={dialogRef}
      title={`Update ${secretName} tags`}
      dialogTitle={
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-medium leading-6 text-zinc-800 dark:text-zinc-200">
            Update <span className="font-mono ph-no-capture break-all">{secretName}</span> tags
          </h3>
          {single && <EnvLabel env={values[0].env} className="text-xs text-neutral-500" />}
        </div>
      }
      buttonVariant="menu"
      buttonContent={
        <>
          <span className={iconBoxClass(size)}>
            <FaTags />
          </span>{' '}
          {across.length > 0 && (
            <span
              className="flex items-center gap-0.5"
              // A tag only some envs have names them
              title={across
                .map(({ tag, envIds }) =>
                  envIds.length === values.length ? tag.name : `${tag.name} (${namesOf(envIds)})`
                )
                .join(', ')}
            >
              {across
                .slice(0, 4)
                .map(({ tag, envIds }) =>
                  envIds.length === values.length ? (
                    <FaCircle
                      key={tag.id}
                      className="text-[7px]"
                      style={{ color: tagColor(tag) }}
                    />
                  ) : (
                    <FaCircle
                      key={tag.id}
                      className="text-[7px] opacity-40"
                      style={{ color: tagColor(tag) }}
                    />
                  )
                )}
              {across.length > 4 && <span className="text-3xs">+{across.length - 4}</span>}
            </span>
          )}
          <span className={labelClass(labelFrom, size)}>Tags</span>
        </>
      }
      buttonProps={{ tabIndex: -1, disabled, size }}
      size="sm"
      onOpen={handleOpen}
      onClose={handleClose}
    >
      <div className="space-y-4 pt-4">
        {mode === 'summary' ? (
          <>
            <p className="text-xs text-neutral-500">
              Each environment{keptEnvNames.length > 0 && ' shown'} has its own tags.
            </p>
            <div className="overflow-hidden rounded-lg ring-1 ring-inset ring-neutral-500/20">
              <table className="w-full text-left">
                <tbody className="divide-y divide-neutral-500/20">
                  {across.map(({ tag, envIds }) => (
                    <tr key={tag.id}>
                      <td className="w-px whitespace-nowrap py-2 pl-3 pr-3">
                        <Tag tag={tag} />
                      </td>
                      <td className="py-2 pr-3">
                        <div className="flex flex-wrap items-center gap-1">{holdersOf(envIds)}</div>
                      </td>
                    </tr>
                  ))}
                  {untagged.length > 0 && (
                    <tr>
                      <td className="w-px whitespace-nowrap py-2 pl-3 pr-3 text-2xs italic text-neutral-500">
                        No tags
                      </td>
                      <td className="py-2 pr-3">
                        <div className="flex flex-wrap items-center gap-1">{chips(untagged)}</div>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-neutral-500">
              To change one environment&apos;s tags, use its value&apos;s menu.
            </p>
          </>
        ) : (
          <>
            <TagChecklist
              orgId={orgId}
              tags={(orgTags?.secretTags ?? []) as SecretTagType[]}
              loading={tagsLoading}
              picked={picked}
              pickedAtOpen={pickedAtOpen}
              onToggle={togglePicked}
              onCreated={(tag) => setPicked((prev) => [...prev, tag])}
            />
            {!single && (
              <p className="text-xs text-neutral-500">
                {mode === 'edit' ? `Applies to ${scope}.` : `Replaces the tags in ${scope}.`}
                {kept && ` ${kept}`}
              </p>
            )}
          </>
        )}

        <div className="flex items-center justify-between gap-2">
          {/* A new tab: the editor behind this dialog may hold unsaved changes */}
          <Link
            href={`/${organisation.name}/settings?tab=apps#tags`}
            target="_blank"
            title="Rename, merge or delete tags"
            className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 hover:text-emerald-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 dark:text-emerald-400"
          >
            Manage tags
            <FaExternalLinkAlt aria-hidden className="text-2xs" />
          </Link>
          <div className="flex justify-end gap-2">
            {mode === 'summary' && (
              <Button variant="secondary" icon={FaTags} onClick={() => setMode('replace')}>
                Set the same tags for all
              </Button>
            )}
            {mode === 'replace' && (
              <Button variant="secondary" onClick={handleCancel}>
                Cancel
              </Button>
            )}
            <Button
              variant="primary"
              icon={FaCheck}
              onClick={mode === 'replace' ? handleSave : () => dialogRef.current?.closeModal()}
            >
              {mode === 'replace' ? 'Save' : 'Done'}
            </Button>
          </div>
        </div>
      </div>
    </GenericDialog>
  )
}
