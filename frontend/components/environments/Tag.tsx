import { SecretTagType } from '@/apollo/graphql'
import clsx from 'clsx'
import { tagColor } from '@/utils/tags'

type TagLike = Pick<SecretTagType, 'name' | 'color'>

/** A tag's color as a dot, where there is no room for the tag itself */
export const TagDot = ({ tag, className }: { tag: TagLike; className?: string }) => (
  <span
    aria-hidden
    // The faint ring keeps a white or black tag visible on a surface of its own color
    className={clsx(
      'inline-block size-2 shrink-0 rounded-full ring-1 ring-inset ring-neutral-500/30',
      className
    )}
    style={{ backgroundColor: tagColor(tag) }}
  />
)

interface TagProps {
  tag: TagLike
  /** `added` and `deleted` show the tag as a change, in a diff */
  buttonVariant?: 'normal' | 'deleted' | 'added'
}

const variantStyles = {
  normal: 'text-zinc-800 ring-neutral-500/15 dark:text-zinc-200',
  deleted:
    'bg-red-500/10 text-red-700 line-through ring-red-500/20 ph-no-capture dark:text-red-400',
  added:
    'bg-emerald-500/10 text-emerald-700 ring-emerald-500/20 ph-no-capture dark:text-emerald-400',
}

export const Tag = ({ tag, buttonVariant = 'normal' }: TagProps) => {
  const color = tagColor(tag)

  return (
    <span
      title={tag.name}
      className={clsx(
        'inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 text-2xs font-medium ring-1 ring-inset',
        variantStyles[buttonVariant]
      )}
      // The tag's own color behind its name, faint enough for the name to read on either theme
      style={buttonVariant === 'normal' ? { backgroundColor: `${color}26` } : undefined}
    >
      <TagDot tag={tag} />
      <span className="truncate">{tag.name}</span>
    </span>
  )
}
