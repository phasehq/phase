'use client'

import { RotationProviderResourceType } from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import { Input } from '@/components/common/Input'
import { GetRotationProviderResources } from '@/graphql/queries/secrets/rotation/getRotationProviderResources.gql'
import { isConfigValueMissing, RotationConfigField } from '@/utils/rotation'
import { useQuery } from '@apollo/client'
import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react'
import clsx from 'clsx'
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
import { FaCheck, FaChevronDown, FaPlus, FaSearch } from 'react-icons/fa'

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

const FieldLabel = ({ field, helpLink }: { field: RotationConfigField; helpLink?: ReactNode }) => (
  <div className="mb-2 flex items-center gap-1 text-xs text-neutral-500">
    {field.label}
    {field.required && <span className="text-red-500">*</span>}
    {helpLink}
  </div>
)

const FieldHelp = ({ field }: { field: RotationConfigField }) =>
  field.help_text ? <div className="text-2xs text-neutral-500">{field.help_text}</div> : null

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
        className="max-h-60 space-y-1 overflow-y-auto overscroll-contain p-1.5"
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
            {loading ? 'Loading…' : search ? `No results for “${typed}”` : 'No options found'}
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

  const nameFor = (id: string) => {
    const option = options.find((o) => o.id === id)
    if (!option) return id
    return showIds && !multiple && option.name !== id ? `${option.name} (${id})` : option.name
  }
  const extra = extraOptions.find((o) => o.id === selectedIds[0])
  const summary: ReactNode = extra ? (
    <span className="flex items-center gap-2">
      {extra.icon}
      {extra.name}
    </span>
  ) : (
    selectedIds.map(nameFor).join(', ')
  )

  return (
    <Popover className="relative">
      {({ open, close }) => (
        <>
          <PopoverButton
            disabled={options.length + extraOptions.length === 0}
            className={clsx(
              'flex w-full items-center justify-between gap-2 border border-neutral-500/20 bg-zinc-100 px-2 py-1.5 text-left text-sm text-zinc-800 focus:outline-none data-[focus]:ring-1 data-[focus]:ring-emerald-500/70 dark:bg-zinc-800/60 dark:text-white',
              open ? 'rounded-t-md' : 'rounded-md'
            )}
          >
            <span className={clsx('truncate', !summary && 'text-neutral-500')}>
              {summary || placeholder}
            </span>
            <FaChevronDown
              className={clsx(
                'shrink-0 transition-transform ease duration-300 text-neutral-500 text-xs',
                open ? 'rotate-180' : 'rotate-0'
              )}
            />
          </PopoverButton>
          <PopoverPanel
            focus
            className="absolute z-10 w-full overflow-hidden rounded-b-md border border-t-0 border-neutral-500/20 bg-zinc-100 shadow-2xl backdrop-blur-md focus:outline-none dark:bg-zinc-800/60"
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
  helpLink,
}: {
  field: RotationConfigField
  value: unknown
  onChange: (value: unknown) => void
  helpLink?: ReactNode
}) => (
  <div className="space-y-1">
    <FieldLabel field={field} helpLink={helpLink} />
    <OptionsPicker
      field={field}
      options={(field.choices ?? []).map((choice) => ({
        id: choice,
        name: field.choice_labels?.[choice] ?? choice,
      }))}
      value={value}
      onChange={onChange}
      placeholder={`Select ${field.label}`}
      showIds={false}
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
  helpLink,
  onPick,
}: {
  providerId: string
  environmentId: string
  credentialId?: string | null
  field: RotationConfigField
  value: unknown
  onChange: (value: unknown) => void
  config: Record<string, unknown>
  helpLink?: ReactNode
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
      <FieldLabel field={field} helpLink={helpLink} />
      {!credentialId ? (
        <div className="text-2xs text-neutral-500">
          Pick service credentials in the previous step to load options.
        </div>
      ) : error && !picks ? (
        <Input
          className="font-mono ph-no-capture"
          placeholder={multiple ? 'Comma-separated IDs' : 'ID'}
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
                  ? `Select ${field.label}`
                  : 'No options found'
          }
        />
      )}
      {error && !loading && (
        <div className="flex items-start justify-between gap-4 text-2xs">
          <div className="text-red-500">Couldn&apos;t load the list. {error.message}</div>
          <Button type="button" variant="text" size="sm" onClick={() => refetch().catch(() => {})}>
            Try again
          </Button>
        </div>
      )}
      <FieldHelp field={field} />
    </div>
  )
}
