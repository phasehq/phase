'use client'

import { RotationProviderResourceType } from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import { Input } from '@/components/common/Input'
import { GetRotationProviderResources } from '@/graphql/queries/secrets/rotation/getRotationProviderResources.gql'
import { isConfigValueMissing, RotationConfigField } from '@/utils/rotation'
import { awsRegions } from '@/utils/syncing/aws'
import { useQuery } from '@apollo/client'
import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react'
import clsx from 'clsx'
import { isEmpty } from 'lodash'
import {
  Fragment,
  KeyboardEvent,
  ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { FaCheck, FaChevronDown, FaExternalLinkAlt, FaPlus, FaSearch } from 'react-icons/fa'

type PickerOption = { id: string; name: string; description?: string; icon?: ReactNode }

// Stands for a choice of the mode field rather than a picked resource.
const MODE_PREFIX = 'mode:'

const asList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.map(String)
    : typeof value === 'string' && value.trim()
      ? value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : []

const FieldLabel = ({ field }: { field: RotationConfigField }) => (
  <div className="mb-2 text-xs text-neutral-500">
    {field.label}
    {field.required && <span className="ml-1 text-red-500">*</span>}
  </div>
)

export const FieldHelp = ({ field }: { field: RotationConfigField }) =>
  field.help_text || field.help_url ? (
    <div className="text-2xs text-neutral-500">
      {field.help_text}{' '}
      {field.help_url && (
        <a
          href={field.help_url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-emerald-600 hover:underline dark:text-emerald-400"
        >
          Learn more <FaExternalLinkAlt className="text-[9px]" />
        </a>
      )}
    </div>
  ) : null

// "user group", but "IAM user"
const inSentence = (label: string) =>
  label.replace(/^[A-Z][a-z]+\b/, (word) => word.toLowerCase())

const regionName = (id: string) => awsRegions.find((r) => r.region === id)?.regionName

// Past this many, the rest are reached by searching.
const MAX_SHOWN = 100

/** Mounted with the panel, so each opening starts unfiltered at the selected option */
const OptionsList = ({
  field,
  options,
  extraOptions,
  selectedIds,
  showIds,
  loading,
  typedIds,
  onPick,
}: {
  field: RotationConfigField
  options: PickerOption[]
  extraOptions: PickerOption[]
  selectedIds: string[]
  showIds: boolean
  loading: boolean
  /** The options couldn't be loaded, so what is typed is the option */
  typedIds: boolean
  onPick: (id: string, typed: string) => void
}) => {
  const listId = useId()
  const [query, setQuery] = useState('')
  const [pointedId, setPointedId] = useState<string | undefined>(selectedIds[0])

  const typed = query.trim()
  const search = typed.toLowerCase()
  const rank = ({ id, name }: PickerOption) => {
    const texts = [id.toLowerCase(), name.toLowerCase()]
    if (texts.includes(search)) return 0
    if (texts.some((text) => text.startsWith(search))) return 1
    return texts.some((text) => text.includes(search)) ? 2 : 3
  }
  const listed = typedIds && typed ? [{ id: typed, name: typed, description: 'Use this existing ID' }] : options
  const matches = search
    ? listed.filter((o) => rank(o) < 3).sort((a, b) => rank(a) - rank(b))
    : listed
  // A name that is taken can't be used for a new one.
  const extras = options.some((o) => o.id.toLowerCase() === search) ? [] : extraOptions
  const rows = [...extras, ...matches.slice(0, MAX_SHOWN)]
  const pointed = rows.findIndex((row) => row.id === pointedId)
  const firstMatch = search && matches.length ? extras.length : 0
  const active = pointed >= 0 ? pointed : firstMatch
  const rowId = (index: number) => `${listId}-${index}`

  useEffect(() => {
    document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' })
  }, [listId, active])

  // Opened near the bottom of the window, or grown by the options that loaded
  useEffect(() => {
    document.getElementById(listId)?.scrollIntoView({ block: 'nearest' })
  }, [listId, loading])

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const to = active + (event.key === 'ArrowDown' ? 1 : -1)
      setPointedId(rows[Math.min(Math.max(to, 0), rows.length - 1)]?.id)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (rows[active]) onPick(rows[active].id, typed)
    }
  }

  return (
    <>
      <label className="flex items-center gap-2 border-b border-neutral-500/20 px-2">
        <FaSearch className="shrink-0 text-2xs text-neutral-500" />
        <input
          role="combobox"
          aria-label={`Search ${field.label}`}
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={rows.length ? rowId(active) : undefined}
          aria-autocomplete="list"
          placeholder={
            typedIds ? 'Type an ID' : extraOptions.length ? 'Search or type a new name' : 'Search'
          }
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setPointedId(undefined)
          }}
          onKeyDown={handleKeyDown}
          className="custom w-full bg-transparent py-1.5 text-sm text-zinc-900 placeholder:text-neutral-500 dark:text-zinc-100"
        />
      </label>
      {/* Keyed by the query, so a new search starts from the top */}
      <div
        key={search}
        id={listId}
        role="listbox"
        aria-label={field.label}
        aria-multiselectable={field.field_type === 'list'}
        className="max-h-60 scroll-mb-4 space-y-1 overflow-y-auto overscroll-contain p-1.5"
      >
        {rows.map((row, index) => {
          const isExtra = index < extras.length
          const selected = selectedIds.includes(row.id)
          return (
            <Fragment key={row.id}>
              {!isExtra && index === extras.length && index > 0 && (
                <div className="border-t border-neutral-500/20" />
              )}
              <div
                id={rowId(index)}
                role="option"
                aria-selected={selected}
                onMouseMove={() => setPointedId(row.id)}
                onClick={() => onPick(row.id, typed)}
                className={clsx(
                  'flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm text-black dark:text-white',
                  index === active && 'bg-zinc-200 dark:bg-zinc-700'
                )}
              >
                <div className="flex min-w-0 items-center gap-2">
                  {row.icon}
                  <div className="min-w-0">
                    <div className="truncate font-medium">
                      {row.name}
                      {isExtra && typed && ` “${typed}”`}
                    </div>
                    {row.description && (
                      <div className="truncate text-2xs text-neutral-500">{row.description}</div>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {showIds && !isExtra && row.name !== row.id && (
                    <span className="font-mono text-2xs text-neutral-500">{row.id}</span>
                  )}
                  {selected && <FaCheck className="text-2xs text-emerald-500" />}
                </div>
              </div>
            </Fragment>
          )
        })}
        {(loading || matches.length === 0) && !typedIds && (
          <div className="px-2 py-1.5 text-xs text-neutral-500">
            {loading
              ? 'Loading…'
              : search
                ? `No results for “${typed}”`
                : `No ${inSentence(field.label)} found`}
          </div>
        )}
        {matches.length > MAX_SHOWN && (
          <div className="px-2 py-1.5 text-xs text-neutral-500">
            {matches.length - MAX_SHOWN} more. Type to filter.
          </div>
        )}
      </div>
    </>
  )
}

const OptionsPicker = ({
  field,
  options,
  value,
  onChange,
  placeholder,
  showIds = true,
  extraOptions = [],
  loading = false,
  typedIds = false,
}: {
  field: RotationConfigField
  options: PickerOption[]
  value: unknown
  onChange: (value: unknown, typed?: string) => void
  placeholder: string
  showIds?: boolean
  extraOptions?: PickerOption[]
  loading?: boolean
  typedIds?: boolean
}) => {
  const multiple = field.field_type === 'list'
  const selectedIds = multiple ? asList(value) : typeof value === 'string' && value ? [value] : []

  const nameFor = (id: string) => options.find((o) => o.id === id)?.name ?? id
  const extra = extraOptions.find((o) => o.id === selectedIds[0])
  const summary: ReactNode = extra ? (
    <span className="flex items-center gap-2">
      {extra.icon}
      {extra.name}
    </span>
  ) : (
    selectedIds.map(nameFor).join(', ')
  )
  const summaryId =
    showIds && !multiple && !extra && selectedIds.find((id) => nameFor(id) !== id)

  return (
    <Popover className="relative">
      {({ open, close }) => (
        <>
          <PopoverButton
            disabled={options.length + extraOptions.length === 0}
            className={clsx(
              'flex w-full items-center gap-2 border border-neutral-500/40 bg-zinc-100 px-2 py-1.5 text-left text-sm text-zinc-800 focus:outline-none data-[focus]:border-emerald-500 dark:bg-zinc-800 dark:text-white',
              open ? 'rounded-t-md' : 'rounded-md'
            )}
          >
            <span className={clsx('grow truncate', !summary && 'text-neutral-500')}>
              {summary || placeholder}
            </span>
            {summaryId && (
              <span className="max-w-[50%] shrink-0 truncate font-mono text-2xs text-neutral-500">
                {summaryId}
              </span>
            )}
            <FaChevronDown
              className={clsx(
                'shrink-0 transition-transform ease duration-300 text-neutral-500 text-xs',
                open ? 'rotate-180' : 'rotate-0'
              )}
            />
          </PopoverButton>
          {/* For the browser's "fill out this field" message, which it doesn't show on a hidden input */}
          {field.required && (
            <input
              required
              value={selectedIds.join()}
              onChange={() => {}}
              tabIndex={-1}
              aria-hidden
              className="custom pointer-events-none absolute inset-0 h-full w-full rounded-md border border-transparent bg-transparent text-transparent caret-transparent focus:border-emerald-500 focus:outline-none"
            />
          )}
          <PopoverPanel
            focus
            className="absolute z-10 w-full overflow-hidden rounded-b-md border border-t-0 border-neutral-500/40 bg-zinc-100 shadow-2xl focus:outline-none dark:bg-zinc-800"
          >
            <OptionsList
              field={field}
              options={options}
              extraOptions={extraOptions}
              selectedIds={selectedIds}
              showIds={showIds}
              loading={loading}
              typedIds={typedIds}
              onPick={(id, typed) => {
                if (multiple)
                  return onChange(
                    selectedIds.includes(id)
                      ? selectedIds.filter((selected) => selected !== id)
                      : [...selectedIds, id]
                  )
                onChange(id, typed)
                close()
              }}
            />
          </PopoverPanel>
        </>
      )}
    </Popover>
  )
}

export const RotationChoicePicker = ({
  field,
  value,
  onChange,
}: {
  field: RotationConfigField
  value: unknown
  onChange: (value: unknown) => void
}) => (
  <div className="space-y-1">
    <FieldLabel field={field} />
    <OptionsPicker
      field={field}
      options={(field.choices ?? []).map((choice) => ({
        id: choice,
        name: field.choice_labels?.[choice] ?? regionName(choice) ?? choice,
      }))}
      value={value}
      onChange={onChange}
      placeholder={`Select ${inSentence(field.label)}`}
      showIds={isEmpty(field.choice_labels)}
    />
    <FieldHelp field={field} />
  </div>
)

export const RotationResourcePicker = ({
  providerId,
  environmentId,
  credentialId,
  field,
  value,
  onChange,
  config,
  onPick,
}: {
  providerId: string
  environmentId: string
  credentialId?: string | null
  field: RotationConfigField
  value: unknown
  onChange: (value: unknown) => void
  config: Record<string, unknown>
  onPick?: (values: Record<string, unknown>) => void
}) => {
  const picks = field.picks?.field ? field.picks : undefined
  const dependencyKey = JSON.stringify(
    Object.fromEntries((field.depends_on ?? []).map((id) => [id, config[id] ?? null]))
  )
  // Debounced so typing into a dependency field doesn't fire a request per keystroke.
  const [scopedConfigKey, setScopedConfigKey] = useState(dependencyKey)
  useEffect(() => {
    const timer = setTimeout(() => setScopedConfigKey(dependencyKey), 400)
    return () => clearTimeout(timer)
  }, [dependencyKey])
  const scopedConfig = useMemo(() => JSON.parse(scopedConfigKey), [scopedConfigKey])

  // A value picked under the old dependencies may not exist under the new ones.
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onPickRef = useRef(onPick)
  onPickRef.current = onPick
  const lastKey = useRef(scopedConfigKey)
  useEffect(() => {
    if (lastKey.current === scopedConfigKey) return
    lastKey.current = scopedConfigKey
    if (picks) onPickRef.current?.({ [picks.field]: '' })
    else onChangeRef.current(field.field_type === 'list' ? [] : '')
  }, [scopedConfigKey, field.field_type, picks])

  const { data, loading, error, refetch } = useQuery(GetRotationProviderResources, {
    variables: {
      providerId,
      authenticationId: credentialId ?? '',
      environmentId,
      resourceType: field.resource_type ?? '',
      config: scopedConfig,
    },
    skip:
      !credentialId ||
      !field.resource_type ||
      (field.depends_on ?? []).some((id) => isConfigValueMissing(scopedConfig[id])),
    fetchPolicy: 'network-only',
    notifyOnNetworkStatusChange: true,
    context: { suppressGlobalErrorToast: true },
  })

  const options: PickerOption[] = (
    (data?.rotationProviderResources ?? []) as Array<RotationProviderResourceType | null>
  )
    .filter((r): r is RotationProviderResourceType => Boolean(r))
    .map((r) => ({ id: r.id, name: r.name, description: r.description }))

  const multiple = field.field_type === 'list'

  // A mode field that picks a resource: the resources, then its other modes.
  const extraOptions: PickerOption[] = picks
    ? (field.choices ?? [])
        .filter((choice) => choice !== picks.value)
        .map((choice) => ({
          id: `${MODE_PREFIX}${choice}`,
          name: field.choice_labels?.[choice] ?? choice,
          description: 'Phase creates it, and deletes it with this rotating secret',
          icon: <FaPlus className="shrink-0 text-2xs text-emerald-500" />,
        }))
    : []
  const pickedValue = picks
    ? value === picks.value
      ? config[picks.field]
      : `${MODE_PREFIX}${String(value ?? '')}`
    : value
  const pick = (next: unknown, typed = '') => {
    if (!picks || !onPick) return onChange(next)
    const id = String(next ?? '')
    if (id.startsWith(MODE_PREFIX))
      onPick({
        [field.id]: id.slice(MODE_PREFIX.length),
        [picks.field]: '',
        ...(typed && Object.fromEntries((picks.new_fields ?? []).map((f) => [f, typed]))),
      })
    else onPick({ [field.id]: picks.value, [picks.field]: id })
  }

  // With nothing to pick, fall back to the first other mode.
  const loaded = Boolean(data) && !loading && !error
  useEffect(() => {
    if (!picks || !loaded || options.length || !extraOptions.length) return
    if (value === picks.value && !config[picks.field]) pick(extraOptions[0].id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, options.length])

  return (
    <div className="space-y-1">
      <FieldLabel field={field} />
      {!credentialId ? (
        <div className="text-2xs text-neutral-500">
          Pick service credentials in the previous step to load options.
        </div>
      ) : error && !picks ? (
        <Input
          className="font-mono ph-no-capture"
          placeholder={multiple ? 'Type comma-separated IDs' : 'Type an ID'}
          value={multiple ? asList(value).join(', ') : typeof value === 'string' ? value : ''}
          setValue={(v) => onChange(v)}
        />
      ) : (
        <OptionsPicker
          field={field}
          options={options}
          extraOptions={extraOptions}
          value={pickedValue}
          onChange={pick}
          loading={loading}
          typedIds={Boolean(error)}
          placeholder={
            loading
              ? 'Loading…'
              : error
                ? 'Type an ID'
                : options.length
                  ? `Select ${inSentence(field.label)}`
                  : `No ${inSentence(field.label)} found`
          }
        />
      )}
      {error && !loading && (!picks || value === picks.value) && (
        <div className="flex items-start justify-between gap-4 text-2xs">
          <div className="text-red-500">Couldn&apos;t load the list. {error.message}</div>
          <Button
            type="button"
            variant="text"
            size="sm"
            classString="shrink-0"
            onClick={() => refetch().catch(() => {})}
          >
            Try again
          </Button>
        </div>
      )}
      <FieldHelp field={field} />
    </div>
  )
}
