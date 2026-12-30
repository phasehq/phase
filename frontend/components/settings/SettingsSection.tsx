import { ReactNode, useId } from 'react'

/**
 * One section of a settings page: its heading and description, then what it holds. Sections stack
 * down the page, and `id` lets a link land on one
 */
export const SettingsSection = (props: {
  id: string
  title: string
  description: ReactNode
  /** The section's main action, at the right of its heading */
  action?: ReactNode
  children: ReactNode
}) => {
  const { id, title, description, action, children } = props
  const headingId = useId()

  return (
    <section id={id} aria-labelledby={headingId} className="scroll-mt-6 space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h3 id={headingId} className="text-sm font-semibold">
            {title}
          </h3>
          <div className="mt-1 space-y-1 text-xs text-neutral-500">{description}</div>
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}
