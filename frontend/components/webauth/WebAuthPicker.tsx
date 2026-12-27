'use client'

import {
  Combobox,
  ComboboxButton,
  ComboboxInput,
  ComboboxOption,
  ComboboxOptions,
} from '@headlessui/react'
import clsx from 'clsx'
import { ReactNode, useState } from 'react'
import { FaCheck, FaChevronDown, FaExternalLinkAlt, FaLevelDownAlt, FaSearch } from 'react-icons/fa'
import { Kbd } from '@/components/syncing/SyncPathInput'

export type WebAuthPickerOption = {
  value: string
  name: string
  icon: ReactNode
  /** Shown at the end of the row: a role, or the AI tool. */
  detail?: ReactNode
  /** Why it cannot be chosen, under its name. */
  note?: string
  disabled?: boolean
  /** Its own page, opened in a new tab. */
  href?: string
}

const pluralize = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

/**
 * Picks one of a list by searching it: what the CLI login signs in as. The same list, rows,
 * links and keys as the path picker of a sync.
 */
export function WebAuthPicker({
  id,
  value,
  onChange,
  options,
  placeholder,
  heading,
  noun,
  disabled = false,
  required = false,
}: {
  id: string
  value: string
  onChange: (value: string) => void
  options: WebAuthPickerOption[]
  placeholder: string
  /** Over the list, e.g. "Service accounts in acme". */
  heading: string
  /** One of what is listed, e.g. "service account". */
  noun: string
  disabled?: boolean
  required?: boolean
}) {
  const [query, setQuery] = useState('')

  const selected = options.find((option) => option.value === value) ?? null
  const needle = query.trim().toLowerCase()
  const shown = needle
    ? options.filter((option) => option.name.toLowerCase().includes(needle))
    : options

  return (
    <Combobox
      value={value}
      onChange={(next: string | null) => {
        if (next) onChange(next)
      }}
      onClose={() => setQuery('')}
      disabled={disabled}
      immediate
    >
      {({ open }) => (
        <>
          <div className="relative flex w-full items-center">
            <div className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center">
              {selected && !open ? (
                selected.icon
              ) : (
                <FaSearch aria-hidden="true" className="size-3 text-neutral-500" />
              )}
            </div>
            <ComboboxInput
              id={id}
              aria-required={required}
              className={clsx(
                // As tall as the other fields of the card, so swapping one for another moves nothing.
                // A long name is cut off with an ellipsis, never run under the chevron.
                'h-10 w-full truncate !pl-9 !pr-8 text-sm',
                disabled && 'cursor-not-allowed opacity-60'
              )}
              displayValue={(chosen: string) =>
                options.find((option) => option.value === chosen)?.name ?? ''
              }
              onChange={(event) => setQuery(event.target.value)}
              // Select the name so typing searches from scratch. Deferred so the click that
              // focused it doesn't undo it.
              onFocus={(event) => {
                const input = event.currentTarget
                requestAnimationFrame(() => input.select())
              }}
              placeholder={placeholder}
              spellCheck={false}
              autoComplete="off"
            />
            <ComboboxButton className="absolute inset-y-0 right-0 flex items-center px-2.5">
              <FaChevronDown
                aria-hidden="true"
                className={clsx(
                  'text-2xs text-neutral-500 transition ease',
                  open ? 'rotate-180' : 'rotate-0'
                )}
              />
            </ComboboxButton>
          </div>

          {/* Anchored in a portal so the card never clips it, and it stays in the viewport. As
              wide as its field and no wider, so it never covers the field beside it. */}
          <ComboboxOptions
            anchor={{ to: 'bottom start', gap: 4, padding: 16 }}
            transition
            className={clsx(
              'z-50 flex w-[var(--input-width)] flex-col',
              'overflow-hidden',
              'rounded-md bg-zinc-200 shadow-2xl ring-1 ring-inset ring-neutral-500/20 dark:bg-zinc-800',
              'text-black focus:outline-none dark:text-white',
              'origin-top transition duration-100 ease-out data-[closed]:scale-95 data-[closed]:opacity-0'
            )}
          >
            <div className="border-b border-neutral-500/20 px-3 py-2">
              <div className="truncate text-xs font-medium">{heading}</div>
              <div className="text-2xs text-neutral-500">{pluralize(options.length, noun)}</div>
            </div>

            {/* Keyed by the query, so the rows remount on every keystroke and the first match
                is the one highlighted */}
            <div
              key={query}
              className="max-h-60 min-h-0 flex-1 overflow-y-auto overscroll-contain p-1"
            >
              {shown.map((option) => (
                <ComboboxOption
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  className={clsx(
                    'group flex items-center gap-2 rounded-md px-2 py-1.5',
                    option.disabled
                      ? 'cursor-not-allowed opacity-60'
                      : 'cursor-pointer data-[focus]:bg-zinc-300 dark:data-[focus]:bg-zinc-700'
                  )}
                >
                  <span className="shrink-0">{option.icon}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-xs" title={option.name}>
                        {option.name}
                      </span>
                      {option.value === value && (
                        <FaCheck
                          aria-hidden="true"
                          className="shrink-0 text-2xs text-emerald-500"
                        />
                      )}
                    </div>
                    {option.note && <div className="text-2xs text-neutral-500">{option.note}</div>}
                  </div>

                  {option.detail && <div className="shrink-0">{option.detail}</div>}

                  <div className="flex shrink-0 items-center gap-1">
                    {option.href && (
                      <a
                        href={option.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={`Open ${option.name} in a new tab`}
                        aria-label={`Open ${option.name} in a new tab`}
                        tabIndex={-1}
                        // Rows are picked on mousedown, so stop it reaching the row, and
                        // prevent its default so focus stays in the input and the arrow keys
                        // keep working. The click still opens the link.
                        onMouseDown={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                        }}
                        onClick={(event) => event.stopPropagation()}
                        className="rounded p-1 text-neutral-500 transition-opacity hover:bg-zinc-200 hover:text-emerald-500 dark:hover:bg-zinc-800 sm:opacity-0 sm:group-hover:opacity-100 sm:group-data-[focus]:opacity-100"
                      >
                        <FaExternalLinkAlt aria-hidden="true" className="text-2xs" />
                      </a>
                    )}
                  </div>
                </ComboboxOption>
              ))}

              {shown.length === 0 && (
                <div className="px-2 py-3 text-xs text-neutral-500">No matching {noun}s</div>
              )}
            </div>

            <div className="hidden flex-wrap items-center gap-x-3 gap-y-1 border-t border-neutral-500/20 px-3 py-1.5 text-2xs text-neutral-500 sm:flex">
              <span className="flex items-center gap-1">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> navigate
              </span>
              <span className="flex items-center gap-1">
                <Kbd>
                  <FaLevelDownAlt className="rotate-90" />
                </Kbd>{' '}
                select
              </span>
              <span className="flex items-center gap-1">
                <Kbd>esc</Kbd> close
              </span>
            </div>
          </ComboboxOptions>
        </>
      )}
    </Combobox>
  )
}
