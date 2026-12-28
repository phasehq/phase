import { Popover, Transition } from '@headlessui/react'
import clsx from 'clsx'
import { Fragment, ReactNode, useEffect } from 'react'
import { FaFilter } from 'react-icons/fa'
import { FaXmark } from 'react-icons/fa6'
import { Checkbox } from './Checkbox'

const SECTION_LABEL =
  'flex items-center justify-between gap-2 px-2 pt-1.5 pb-0.5 text-3xs font-semibold uppercase tracking-widest text-neutral-500'

/** A group of a filter menu's rows, with the search qualifier that does the same */
export const FilterHeading = ({
  label,
  hint,
  divider,
}: {
  label: string
  hint: string
  divider?: boolean
}) => (
  <div className={clsx(SECTION_LABEL, divider && 'mt-1 border-t border-neutral-500/15')}>
    <span>{label}</span>
    <span className="font-mono font-semibold normal-case tracking-normal text-neutral-500">
      {hint}
    </span>
  </div>
)

export const FilterRow = ({
  active,
  onToggle,
  icon,
  label,
}: {
  active: boolean
  onToggle: () => void
  icon: ReactNode
  label: ReactNode
}) => (
  <div
    role="button"
    tabIndex={0}
    onClick={onToggle}
    onKeyDown={(e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        onToggle()
      }
    }}
    className={clsx(
      'flex items-center justify-between gap-2 w-full px-2 py-1 text-left rounded-md cursor-pointer transition ease hover:bg-zinc-100 dark:hover:bg-zinc-700',
      active ? 'font-semibold text-neutral-900 dark:text-neutral-100' : 'text-neutral-500'
    )}
  >
    <span className="flex items-center gap-2 min-w-0">
      {icon}
      <span className="truncate">{label}</span>
    </span>
    <Checkbox checked={active} onChange={() => onToggle()} size="sm" />
  </div>
)

// Reports the Popover's open state up to the parent (so the sticky toolbar can be
// lifted above the secret rows' hover menus while the menu is open).
const OpenObserver = ({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange?: (open: boolean) => void
}) => {
  useEffect(() => {
    onOpenChange?.(open)
  }, [open, onOpenChange])
  return null
}

/** The Filter button of a list's toolbar, and its menu of FilterHeadings and FilterRows */
export const FilterPopover = ({
  count,
  onClear,
  onOpenChange,
  width = 'w-52',
  children,
}: {
  /** How many filters are on */
  count: number
  onClear: () => void
  onOpenChange?: (open: boolean) => void
  /** The menu's width class */
  width?: string
  children: ReactNode
}) => {
  const active = count > 0

  return (
    <Popover as="div" className="flex relative">
      {({ open }) => (
        <>
          <OpenObserver open={open} onOpenChange={onOpenChange} />
          <Popover.Button as={Fragment}>
            <button
              className={clsx(
                'bg-zinc-100 dark:bg-zinc-800 transition ease px-2 py-1 text-xs rounded-md flex items-center gap-2',
                open || active
                  ? 'text-neutral-900 dark:text-neutral-100'
                  : 'text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100'
              )}
            >
              <FaFilter />
              {/* Only the icon on a phone, leaving the search the room */}
              <span className="max-md:sr-only">Filter</span>
              {count > 0 && (
                <span className="flex items-center justify-center min-w-[1.1rem] h-[1.1rem] px-1 rounded-full bg-zinc-300 dark:bg-zinc-600 text-zinc-700 dark:text-zinc-200 text-3xs font-semibold">
                  {count}
                </span>
              )}
            </button>
          </Popover.Button>
          <Transition
            as={Fragment}
            enter="transition duration-100 ease-out"
            enterFrom="transform scale-95 opacity-0"
            enterTo="transform scale-100 opacity-100"
            leave="transition duration-75 ease-out"
            leaveFrom="transform scale-100 opacity-100"
            leaveTo="transform scale-95 opacity-0"
          >
            <Popover.Panel
              className={clsx(
                'absolute z-20 left-0 origin-top-left max-md:left-auto max-md:right-0 max-md:origin-top-right top-10 p-1.5 ring-1 ring-inset ring-neutral-500/20 bg-zinc-200 dark:bg-zinc-800 rounded-md shadow-xl text-2xs 2xl:text-xs max-h-[70vh] overflow-y-auto',
                width
              )}
            >
              {children}

              {active && (
                <div className="mt-1 pt-1 border-t border-neutral-500/20">
                  <button
                    type="button"
                    onClick={onClear}
                    className="flex items-center gap-2 w-full px-2 py-1 text-left rounded-md text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition ease"
                  >
                    <FaXmark className="shrink-0" />
                    Clear filters
                  </button>
                </div>
              )}
            </Popover.Panel>
          </Transition>
        </>
      )}
    </Popover>
  )
}
