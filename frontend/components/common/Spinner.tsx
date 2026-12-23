import clsx from 'clsx'

const SIZES = {
  xs: 'border-[2px] h-[14px] w-[14px]',
  sm: 'border-2 h-4 w-4',
  md: 'border-3 h-6 w-6',
  lg: 'border-4 h-8 w-8',
  xl: 'border-6 h-12 w-12',
}

const CURSOR_SIZES = {
  xs: 'text-[11px]',
  sm: 'text-sm',
  md: 'text-xl',
  lg: 'text-xl',
  xl: 'text-xl',
}

const COLORS = {
  amber: 'border-amber-500',
  neutral: 'border-neutral-500',
}

interface SpinnerProps {
  size: 'xs' | 'sm' | 'md' | 'lg' | 'xl'
  /** Draws a ring in this colour instead of the cursor */
  color?: 'amber' | 'neutral'
  /** Draws the cursor in the surrounding text's colour, such as a button's label */
  inheritColor?: boolean
}

/** A cursor in the space of the icon it stands in for, so swapping the two moves nothing */
export function IconSpinner({ className }: { className: string }) {
  return (
    <span className={clsx('inline-flex shrink-0 items-center justify-center', className)}>
      <Spinner size="xs" inheritColor />
    </span>
  )
}

export default function Spinner({ size, color, inheritColor }: SpinnerProps) {
  const BASE_STYLE =
    'inline-block animate-spin rounded-full border-4 border-solid border-r-transparent align-[-0.125em] motion-reduce:animate-[spin_1.5s_linear_infinite]'

  return (
    <div
      className={
        color
          ? clsx(BASE_STYLE, SIZES[size], COLORS[color])
          : clsx('flip-cursor', CURSOR_SIZES[size], !inheritColor && 'dark:text-zinc-100')
      }
      role="status"
    >
      <span className="!absolute !-m-px !h-px !w-px !overflow-hidden !whitespace-nowrap !border-0 !p-0 ![clip:rect(0,0,0,0)]">
        Loading...
      </span>
    </div>
  )
}
