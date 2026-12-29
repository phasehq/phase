import clsx from 'clsx'
import Link from 'next/link'
import { HTMLAttributes, ReactNode, Ref } from 'react'
import {
  FaArrowRight,
  FaChevronRight,
  FaCircle,
  FaExclamationTriangle,
  FaFolder,
} from 'react-icons/fa'
import { EnvironmentType } from '@/apollo/graphql'
import { agentCardSurface } from '@/components/agents/AgentUI'
import { envColor } from '@/utils/environment'

/** A titled card of ListRows, such as an app's syncs, in the colours of the Agents list */
export const ListGroup = ({
  label,
  color,
  detail,
  link,
  children,
}: {
  label: string
  /** A dot before the label, such as an environment's */
  color?: string
  /** After the label, e.g. "3 syncs · 1 failing" */
  detail?: ReactNode
  link?: { label: string; href: string }
  children: ReactNode
}) => (
  <section className={clsx(agentCardSurface(), 'overflow-hidden')}>
    <header className="flex items-center gap-2 border-b border-neutral-500/20 bg-neutral-500/5 px-4 py-2 text-xs">
      {color && <FaCircle aria-hidden className="shrink-0 text-[7px]" style={{ color }} />}
      <h3 className="max-w-[50%] shrink-0 truncate font-semibold text-zinc-800 dark:text-zinc-200">
        {label}
      </h3>
      <span className="min-w-0 truncate text-neutral-500">{detail}</span>
      {link && (
        <Link
          href={link.href}
          className="ml-auto flex shrink-0 items-center gap-1 text-2xs text-emerald-600 hover:underline dark:text-emerald-400"
        >
          {link.label} <FaArrowRight aria-hidden className="text-[9px]" />
        </Link>
      )}
    </header>
    {children}
  </section>
)

export const ListRows = ({ children }: { children: ReactNode }) => (
  <ul className="divide-y divide-zinc-500/20">{children}</ul>
)

/** One item of a grouped list, as a button that opens it */
export const ListRow = ({
  icon,
  title,
  meta,
  aside,
  dimmed,
  onOpen,
  openLabel,
  rowRef,
  ...rest
}: {
  icon: ReactNode
  /** The first line */
  title: ReactNode
  /** The smaller line under it */
  meta: ReactNode
  /** At the row's end, such as its status */
  aside: ReactNode
  /** Paused, or otherwise not in use */
  dimmed?: boolean
  onOpen: () => void
  openLabel: string
  rowRef?: Ref<HTMLLIElement>
} & Omit<HTMLAttributes<HTMLLIElement>, 'title'>) => (
  <li ref={rowRef} {...rest}>
    <button
      type="button"
      onClick={onOpen}
      title={openLabel}
      className={clsx(
        'group flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors focus:outline-none',
        'hover:bg-neutral-500/5 focus-visible:bg-neutral-500/5 dark:hover:bg-neutral-500/10 dark:focus-visible:bg-neutral-500/10',
        dimmed && 'text-zinc-500 dark:text-zinc-400'
      )}
    >
      <span className={clsx('flex w-5 shrink-0 justify-center text-xl', dimmed && 'opacity-60')}>
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-1.5 text-sm leading-6">{title}</div>
        <div className="flex min-w-0 items-center gap-x-3 text-2xs leading-5 text-neutral-500 max-sm:flex-wrap">
          {meta}
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-end text-right text-zinc-900 dark:text-zinc-100 max-sm:max-w-[45%]">
        {aside}
      </div>
      <FaChevronRight
        aria-hidden
        className="shrink-0 text-[10px] text-neutral-400 transition-colors group-hover:text-zinc-700 dark:text-neutral-600 dark:group-hover:text-zinc-300"
      />
    </button>
  </li>
)

/** After a row's name, on a line of its own on phones; a long one fades out rather than wrapping */
export const ListRowDetail = ({ children }: { children: ReactNode }) => (
  <>
    <span aria-hidden className="hidden shrink-0 text-neutral-500 sm:inline">
      ·
    </span>
    <div className="min-w-0 basis-full overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,#000_calc(100%-1.5rem),transparent)] sm:grow sm:basis-0">
      {children}
    </div>
  </>
)

export const ListRowName = ({ children, paused }: { children: ReactNode; paused?: boolean }) => (
  <>
    <span className="min-w-0 truncate font-medium text-zinc-900 dark:text-zinc-100">
      {children}
    </span>
    {paused && (
      <span className="shrink-0 rounded bg-neutral-500/20 px-1.5 text-2xs leading-4 text-neutral-500">
        Paused
      </span>
    )}
  </>
)

/** The environment a row is in, for its smaller line */
export const ListRowEnv = ({ environment }: { environment: EnvironmentType }) => (
  <span className="flex min-w-0 items-center gap-1.5">
    <FaCircle
      aria-hidden
      className="shrink-0 text-[6px]"
      style={{ color: envColor(environment) }}
    />
    <span className="truncate">{environment.name}</span>
  </span>
)

export const ListRowFolder = ({ path, title = 'Folder' }: { path: string; title?: string }) => (
  <span className="flex shrink-0 items-center gap-1 font-mono" title={title}>
    <FaFolder aria-hidden className="text-[9px]" />
    {path}
  </span>
)

export const ListRowNoCredentials = () => (
  <span className="flex shrink-0 items-center gap-1 text-amber-600 dark:text-amber-500">
    <FaExclamationTriangle aria-hidden className="text-[9px]" />
    No credentials
  </span>
)
