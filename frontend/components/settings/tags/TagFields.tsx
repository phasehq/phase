import { useId, useRef } from 'react'
import { FaCheck, FaPalette } from 'react-icons/fa'
import clsx from 'clsx'
import { Input } from '@/components/common/Input'
import { Tag } from '@/components/environments/Tag'
import { colors, getContrastingTextColor } from '@/utils/copy'
import { TAG_NAME_MAX_LENGTH, cleanTagName } from '@/utils/tags'

const swatchClass =
  'flex size-6 items-center justify-center rounded-full ring-1 ring-inset ring-neutral-500/40 transition ease hover:scale-110'

const TagColorPicker = (props: { color: string; setColor: (color: string) => void }) => {
  const { color, setColor } = props
  const customInputRef = useRef<HTMLInputElement>(null)
  const isCustom = !!color && !colors.includes(color.toLowerCase())

  return (
    <div role="radiogroup" aria-label="Tag color" className="grid w-fit grid-cols-10 gap-1.5">
      {colors.map((option) => {
        const selected = color.toLowerCase() === option
        return (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option}
            title={option}
            className={swatchClass}
            style={{ backgroundColor: option }}
            onClick={() => setColor(option)}
          >
            {selected && (
              <FaCheck className="text-2xs" style={{ color: getContrastingTextColor(option) }} />
            )}
          </button>
        )
      })}
      <button
        type="button"
        role="radio"
        aria-checked={isCustom}
        aria-label="Custom color"
        title="Custom color"
        className={clsx(swatchClass, !isCustom && 'text-neutral-500')}
        style={
          isCustom ? { backgroundColor: color, color: getContrastingTextColor(color) } : undefined
        }
        onClick={() => customInputRef.current?.click()}
      >
        <FaPalette className="text-2xs" />
      </button>
      <input
        ref={customInputRef}
        type="color"
        tabIndex={-1}
        aria-hidden
        value={color || '#000000'}
        onChange={(e) => setColor(e.target.value)}
        className="hidden"
      />
    </div>
  )
}

/** The name and color of a tag being created or edited, with a preview of the tag */
export const TagFields = (props: {
  name: string
  setName: (name: string) => void
  color: string
  setColor: (color: string) => void
}) => {
  const { name, setName, color, setColor } = props
  const nameId = useId()

  return (
    <div className="space-y-4">
      <Input
        id={nameId}
        label="Name"
        value={name}
        setValue={setName}
        placeholder="Tag name"
        maxLength={TAG_NAME_MAX_LENGTH}
        autoComplete="off"
        required
        autoFocus
      />
      <div className="space-y-2">
        <div className="text-xs text-neutral-500">Color</div>
        <TagColorPicker color={color} setColor={setColor} />
      </div>
      <div className="flex items-center gap-2">
        <span className="text-xs text-neutral-500">Preview</span>
        <Tag tag={{ name: cleanTagName(name) || 'Tag name', color }} />
      </div>
    </div>
  )
}
