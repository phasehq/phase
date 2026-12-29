import { EnvironmentType, ProviderCredentialsType } from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import Spinner from '@/components/common/Spinner'
import { plural } from '@/utils/copy'
import { envColor } from '@/utils/environment'
import {
  Combobox,
  ComboboxButton,
  ComboboxInput,
  ComboboxOption,
  ComboboxOptions,
  Description,
  Field,
  Input,
  Label,
  Listbox,
  ListboxButton,
  ListboxOption,
  ListboxOptions,
  Radio,
  RadioGroup,
} from '@headlessui/react'
import clsx from 'clsx'
import { createContext, InputHTMLAttributes, ReactNode, useContext, useState } from 'react'
import {
  FaArrowDown,
  FaArrowRight,
  FaCheck,
  FaChevronDown,
  FaExchangeAlt,
  FaKey,
} from 'react-icons/fa'
import { SyncPathInput } from './SyncPathInput'
import { SyncSource } from './useSyncForm'

export const SYNC_LABEL = 'block text-xs text-neutral-500'

export const Required = () => (
  <span aria-hidden className="text-red-500">
    {' '}
    *
  </span>
)

/** A titled group of a sync form's fields */
export const SyncFormSection = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="space-y-3">
    <h4 className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">{title}</h4>
    {children}
  </section>
)

/** Between where a sync reads from and where it sends to */
export const SyncFlowDivider = () => (
  <div aria-hidden className="flex items-center gap-3">
    <div className="h-px flex-1 bg-neutral-500/20" />
    <FaArrowDown className="text-2xs text-neutral-500" />
    <div className="h-px flex-1 bg-neutral-500/20" />
  </div>
)

/** Pill-shaped radio buttons, for a short list of choices */
export const SyncPills = <T extends string | boolean>(props: {
  label: string
  value: T | null
  onChange: (value: T) => void
  options: { value: T; label: ReactNode; title?: string }[]
  required?: boolean
}) => {
  const { label, value, onChange, options, required } = props

  return (
    // Not in a Field, which ties the label to the first pill: clicking it would choose that one
    <RadioGroup value={value ?? undefined} onChange={onChange} className="space-y-1.5">
      <Label className={SYNC_LABEL}>
        {label}
        {required && <Required />}
      </Label>
      <div className="flex flex-wrap gap-1.5">
        {options.map((option) => (
          <Radio
            key={String(option.value)}
            value={option.value}
            title={option.title}
            className={clsx(
              'flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-xs ring-1 ring-inset transition-colors focus:outline-none',
              'text-zinc-700 ring-neutral-500/30 hover:bg-zinc-200 dark:text-zinc-300 dark:hover:bg-zinc-800',
              'data-[checked]:bg-emerald-500/10 data-[checked]:font-medium data-[checked]:text-zinc-900 data-[checked]:ring-emerald-500/60 dark:data-[checked]:text-zinc-100',
              'data-[focus]:outline data-[focus]:outline-2 data-[focus]:outline-offset-1 data-[focus]:outline-emerald-500'
            )}
          >
            {option.label}
          </Radio>
        ))}
      </div>
    </RadioGroup>
  )
}

/** A text field, as tall as the pickers beside it */
export const SyncTextField = ({
  label,
  value,
  onChange,
  required,
  hint,
  error,
  ...inputProps
}: {
  label: string
  value: string
  onChange: (value: string) => void
  required?: boolean
  hint?: ReactNode
  /** Shown in place of the hint */
  error?: ReactNode
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'required'>) => (
  <Field className="min-w-0 space-y-1.5">
    <Label className={SYNC_LABEL}>
      {label}
      {required && <Required />}
    </Label>
    <Input
      autoComplete="off"
      spellCheck={false}
      {...inputProps}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      required={required}
      invalid={Boolean(error)}
      className="w-full data-[invalid]:!ring-red-500"
    />
    {(error || hint) && (
      <Description
        as="div"
        className={clsx('text-2xs', error ? 'text-red-500' : 'text-neutral-500')}
      >
        {error || hint}
      </Description>
    )}
  </Field>
)

/** Picks one of a list fetched from the service, filtering it as you type */
export const SyncCombobox = <T,>(props: {
  label: string
  items: T[]
  value: T | null
  onChange: (item: T | null) => void
  itemKey: (item: T) => string
  itemLabel: (item: T) => string
  /** A second line under the item, such as its id */
  itemDetail?: (item: T) => ReactNode
  /** More to find the item by as you type, such as a name its second line shows */
  itemSearch?: (item: T) => string
  /** Shown at the end of the item's row */
  itemBadge?: (item: T) => ReactNode
  /** Offers no choice at all, with this label */
  noneLabel?: string
  placeholder?: string
  required?: boolean
  disabled?: boolean
}) => {
  const {
    label,
    items,
    value,
    onChange,
    itemKey,
    itemLabel,
    itemDetail,
    itemSearch,
    itemBadge,
    noneLabel,
    placeholder,
    required = true,
    disabled,
  } = props

  const [query, setQuery] = useState('')

  const typed = query.trim().toLowerCase()
  const filtered =
    typed === ''
      ? items
      : items.filter((item) =>
          `${itemLabel(item)}\n${itemSearch?.(item) ?? ''}`.toLowerCase().includes(typed)
        )

  const optionStyle =
    'group flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 data-[focus]:bg-zinc-300 dark:data-[focus]:bg-zinc-700'

  return (
    <Field className="min-w-0 space-y-1.5" disabled={disabled}>
      <Label className={SYNC_LABEL}>
        {label}
        {required && <Required />}
      </Label>
      <Combobox
        value={value}
        // Picking the selected item again changes nothing, so what was chosen under it is kept
        onChange={(item: T | null) => {
          if (item && value && itemKey(item) === itemKey(value)) return
          onChange(item)
        }}
        // Items are fetched again on each visit, so compare them by key rather than identity
        by={(a: T | null, b: T | null) => (a && b ? itemKey(a) === itemKey(b) : a === b)}
        onClose={() => setQuery('')}
        immediate
      >
        <div className="relative">
          <ComboboxInput
            className="w-full !pr-8 disabled:cursor-not-allowed disabled:opacity-60"
            displayValue={(item: T | null) => (item ? itemLabel(item) : '')}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={placeholder ?? noneLabel}
            required={required}
            autoComplete="off"
            spellCheck={false}
          />
          <ComboboxButton className="group absolute inset-y-0 right-0 flex items-center px-2.5">
            <FaChevronDown className="text-xs text-neutral-500 transition-transform group-data-[open]:rotate-180" />
          </ComboboxButton>
        </div>
        <ComboboxOptions
          anchor={{ to: 'bottom start', gap: 4, padding: 16 }}
          transition
          className={clsx(
            'z-50 max-h-72 w-[var(--input-width)] min-w-[min(16rem,calc(100vw-2rem))] overflow-y-auto p-1',
            'rounded-md bg-zinc-200 shadow-2xl ring-1 ring-inset ring-neutral-500/20 focus:outline-none dark:bg-zinc-800',
            'origin-top transition duration-100 ease-out data-[closed]:scale-95 data-[closed]:opacity-0'
          )}
        >
          {noneLabel && query === '' && (
            <ComboboxOption value={null} className={optionStyle}>
              <span className="flex-1 text-sm italic text-neutral-500">{noneLabel}</span>
              <FaCheck className="invisible shrink-0 text-xs text-emerald-500 group-data-[selected]:visible" />
            </ComboboxOption>
          )}
          {filtered.map((item) => (
            <ComboboxOption key={itemKey(item)} value={item} className={optionStyle}>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-zinc-900 dark:text-zinc-100">
                  {itemLabel(item)}
                </div>
                {itemDetail && (
                  <div className="truncate font-mono text-2xs text-neutral-500">
                    {itemDetail(item)}
                  </div>
                )}
              </div>
              {itemBadge?.(item)}
              <FaCheck className="invisible shrink-0 text-xs text-emerald-500 group-data-[selected]:visible" />
            </ComboboxOption>
          ))}
          {filtered.length === 0 && (
            <div className="px-2 py-1.5 text-xs text-neutral-500">
              {items.length === 0 ? 'None found' : 'No matches'}
            </div>
          )}
        </ComboboxOptions>
      </Combobox>
    </Field>
  )
}

const EnvDot = ({ env }: { env: EnvironmentType }) => (
  <span
    aria-hidden
    className="size-2 shrink-0 rounded-full"
    style={{ backgroundColor: envColor(env) }}
  />
)

/** Picks one of the app's environments, listed with how many secrets each holds */
const SyncEnvironmentSelect = (props: {
  environments: EnvironmentType[]
  value: EnvironmentType | null
  onChange: (envId: string) => void
}) => {
  const { environments, value, onChange } = props

  return (
    <Field className="min-w-0 space-y-2">
      <Label className={SYNC_LABEL}>
        Environment
        <Required />
      </Label>
      <Listbox value={value?.id ?? ''} onChange={onChange}>
        <ListboxButton
          className={clsx(
            'group flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm focus:outline-none',
            'bg-zinc-100 text-zinc-800 ring-1 ring-inset ring-neutral-500/40 dark:bg-zinc-800/60 dark:text-white',
            'data-[focus]:ring-emerald-500 data-[open]:ring-emerald-500'
          )}
        >
          {value && <EnvDot env={value} />}
          <span className="min-w-0 flex-1 truncate">{value?.name ?? 'Choose an environment'}</span>
          <FaChevronDown className="shrink-0 text-xs text-neutral-500 transition-transform group-data-[open]:rotate-180" />
        </ListboxButton>
        <ListboxOptions
          anchor={{ to: 'bottom start', gap: 4, padding: 16 }}
          transition
          className={clsx(
            'z-50 max-h-80 w-[var(--button-width)] overflow-y-auto p-1',
            'rounded-md bg-zinc-200 shadow-2xl ring-1 ring-inset ring-neutral-500/20 focus:outline-none dark:bg-zinc-800',
            'origin-top transition duration-100 ease-out data-[closed]:scale-95 data-[closed]:opacity-0'
          )}
        >
          {environments.map((env) => (
            <ListboxOption
              key={env.id}
              value={env.id}
              className="group flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 data-[focus]:bg-zinc-300 dark:data-[focus]:bg-zinc-700"
            >
              <EnvDot env={env} />
              <span className="min-w-0 flex-1 truncate text-sm text-zinc-900 dark:text-zinc-100">
                {env.name}
              </span>
              <span className="shrink-0 text-2xs tabular-nums text-neutral-500">
                {plural(env.secretCount ?? 0, 'secret')}
              </span>
              <FaCheck className="invisible shrink-0 text-xs text-emerald-500 group-data-[selected]:visible" />
            </ListboxOption>
          ))}
        </ListboxOptions>
      </Listbox>
    </Field>
  )
}

/** The environment and folder a sync sends */
export const SyncSourceFields = ({ appId, source }: { appId: string; source: SyncSource }) => (
  <SyncFormSection title="Source">
    <div className="grid gap-4 sm:grid-cols-2">
      <SyncEnvironmentSelect
        environments={source.environments}
        value={source.env}
        onChange={source.setEnvId}
      />
      <SyncPathInput
        appId={appId}
        env={source.env}
        path={source.path}
        setPath={source.setPath}
        label="Folder"
        moved={source.moved}
      />
    </div>
  </SyncFormSection>
)

/** The credentials in use, once the service has accepted them */
export const SyncCredentialBar = ({
  credential,
  onChange,
}: {
  credential: ProviderCredentialsType | null
  onChange: () => void
}) => (
  <div className="flex items-center justify-between gap-3 rounded-lg px-3 py-2 ring-1 ring-inset ring-neutral-500/20">
    <div className="flex min-w-0 items-center gap-2 text-xs">
      <FaKey aria-hidden className="shrink-0 text-neutral-500" />
      <span className="shrink-0 text-neutral-500">Credentials</span>
      <span className="truncate font-medium text-zinc-900 dark:text-zinc-100">
        {credential?.name}
      </span>
    </div>
    <Button type="button" variant="secondary" size="sm" icon={FaExchangeAlt} onClick={onChange}>
      Change
    </Button>
  </div>
)

/** Where the credentials were checked, such as a vault or a project */
export const SyncDestinationBar = ({
  fields,
  onChange,
}: {
  fields: { label: string; value: string }[]
  onChange: () => void
}) => (
  <div className="flex items-center justify-between gap-3 rounded-lg px-3 py-2 ring-1 ring-inset ring-neutral-500/20">
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs">
      {fields.map(({ label, value }) => (
        <span key={label} className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-neutral-500">{label}</span>
          <span className="truncate font-mono text-zinc-900 dark:text-zinc-100">{value}</span>
        </span>
      ))}
    </div>
    <Button type="button" variant="secondary" size="sm" icon={FaExchangeAlt} onClick={onChange}>
      Change
    </Button>
  </div>
)

/** What goes opposite the form's submit button, such as deleting the sync it edits */
export const SyncFormFooterStart = createContext<ReactNode>(null)

/** The row under a form, or under the settings of a sync that can't be edited */
export const SyncFormFooterRow = ({ children }: { children?: ReactNode }) => {
  const start = useContext(SyncFormFooterStart)

  if (!start) return children ? <div className="flex justify-end pt-2">{children}</div> : null

  return (
    <div className="flex items-center justify-between gap-4 border-t border-neutral-500/20 pt-4">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">{start}</div>
      {children}
    </div>
  )
}

/** While an existing sync's settings load */
export const SyncFormLoading = () => (
  <>
    <div className="flex items-center justify-center gap-2 py-12 text-xs text-neutral-500">
      <Spinner size="sm" color="neutral" />
      Loading settings…
    </div>
    <SyncFormFooterRow />
  </>
)

/** The form's submit button: on to the settings, then create or save */
export const SyncFormFooter = ({
  onSettings,
  editing,
  unchanged,
  loading,
}: {
  /** Whether the form is past its credentials step */
  onSettings: boolean
  editing: boolean
  /** Nothing to save: the sync's settings are as they were */
  unchanged: boolean
  loading: boolean
}) => (
  <SyncFormFooterRow>
    {onSettings ? (
      <Button
        type="submit"
        variant="primary"
        icon={FaCheck}
        isLoading={loading}
        disabled={unchanged}
      >
        {editing ? 'Save' : 'Create'}
      </Button>
    ) : (
      <Button
        type="submit"
        variant="primary"
        icon={FaArrowRight}
        iconPosition="right"
        isLoading={loading}
      >
        Next
      </Button>
    )}
  </SyncFormFooterRow>
)
