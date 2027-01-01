import { EnvironmentType } from '@/apollo/graphql'
import { Label, Radio, RadioGroup } from '@headlessui/react'
import clsx from 'clsx'
import {
  FormEvent,
  Fragment,
  forwardRef,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'
import { FaArrowsRotate, FaCheck, FaEye, FaEyeSlash, FaWandMagicSparkles } from 'react-icons/fa6'
import { Button, ButtonSize } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import { Input } from '@/components/common/Input'
import {
  PASSPHRASE_BITS_PER_WORD,
  SECRET_FORMAT_LABELS,
  SECRET_FORMAT_TYPES,
  SecretFormat,
  generateSecretValue,
  hasFixedLength,
  readLastSecretFormat,
  secretFormatLength,
  secretLengthLimits,
  writeLastSecretFormat,
} from '@/utils/secretGenerator'
import { EnvLabel } from './EnvLabel'
import { LabelFrom, iconBoxClass, labelClass } from './menuLabels'

// The slider's reach in characters; the box beside it takes any length up to the limit
const SLIDER_CHARACTERS = { min: 8, max: 128 }

const FORMAT_OPTIONS = SECRET_FORMAT_TYPES.map((type) => ({
  value: type,
  label: SECRET_FORMAT_LABELS[type].label,
}))

/** The format pills and length. Mounted while the dialog is open, so it reads storage then */
const GeneratorForm = ({
  note,
  useLabel = 'Use value',
  onUse,
}: {
  /** Said after the format's hint, such as what the value replaces */
  note?: string
  useLabel?: string
  onUse: (value: string, format: SecretFormat) => void
}) => {
  const id = useId()
  const [initial] = useState(readLastSecretFormat)
  const [type, setType] = useState(initial.type)
  // A length in characters and one in words, each kept while the other's format is picked
  const [lengths, setLengths] = useState(() => {
    const words = secretLengthLimits('passphrase')
    const characters = secretLengthLimits('hex')
    const at = secretLengthLimits(initial.type).unit
    return {
      words: String(at === 'words' ? initial.length : words.fallback),
      characters: String(at === 'characters' ? initial.length : characters.fallback),
    }
  })

  const fixed = hasFixedLength(type)
  const limits = secretLengthLimits(type)
  const length = lengths[limits.unit]
  const setLength = (next: string) => setLengths((current) => ({ ...current, [limits.unit]: next }))
  const typed = Number(length)
  const lengthValid = Number.isInteger(typed) && typed >= limits.min && typed <= limits.max
  const format: SecretFormat = { type, length: lengthValid ? typed : limits.fallback }
  // A format with a fixed length shows the length it always has
  const shownLength = fixed ? String(secretFormatLength(format)) : length
  const slider = limits.unit === 'words' ? limits : SLIDER_CHARACTERS
  const lengthLabel = limits.unit === 'words' ? 'Words' : 'Length'
  const hint =
    type === 'passphrase' && lengthValid
      ? `${typed} random words, about ${typed * PASSPHRASE_BITS_PER_WORD} bits`
      : SECRET_FORMAT_LABELS[type].hint

  // The value on offer: made again whenever the format or length changes, and on Regenerate
  const ready = fixed || lengthValid
  const previewOf = ready ? `${type}:${format.length}` : ''
  const make = () => ({ of: previewOf, value: ready ? generateSecretValue(format) : '' })
  const [preview, setPreview] = useState(make)
  if (preview.of !== previewOf) setPreview(make())
  const [previewShown, setPreviewShown] = useState(true)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!ready || preview.of !== previewOf) return
    writeLastSecretFormat(format)
    onUse(preview.value, format)
  }

  return (
    <form className="space-y-4 pt-4" onSubmit={submit}>
      <RadioGroup value={type} onChange={setType} className="space-y-1.5">
        <Label className="block text-xs text-neutral-500">Format</Label>
        <div className="flex flex-wrap gap-1.5">
          {FORMAT_OPTIONS.map((option) => (
            <Radio key={option.value} value={option.value} as={Fragment}>
              {({ checked }) => (
                <Button type="button" variant={checked ? 'primary' : 'secondary'}>
                  {option.label}
                </Button>
              )}
            </Radio>
          ))}
        </div>
      </RadioGroup>
      <div className="space-y-1.5">
        <label htmlFor={`${id}-length`} className="block text-xs text-neutral-500">
          {lengthLabel}
        </label>
        <div className={clsx('flex items-center gap-3', fixed && 'opacity-60')}>
          <input
            type="range"
            aria-label={lengthLabel}
            className="custom h-1.5 min-w-0 flex-1 cursor-pointer !p-0 accent-emerald-500 disabled:cursor-not-allowed"
            min={slider.min}
            max={slider.max}
            step={1}
            // A longer length, typed in the box, leaves it at its end
            value={Math.min(Math.max(Number(shownLength) || slider.min, slider.min), slider.max)}
            onChange={(e) => setLength(e.target.value)}
            disabled={fixed}
          />
          <div className="w-20 shrink-0">
            <Input
              id={`${id}-length`}
              className="text-center"
              type="number"
              inputMode="numeric"
              min={limits.min}
              max={limits.max}
              step={1}
              value={shownLength}
              setValue={setLength}
              disabled={fixed}
              aria-invalid={!fixed && !lengthValid}
            />
          </div>
        </div>
      </div>
      <p className="text-xs text-neutral-500">
        {fixed || lengthValid ? `${hint}.` : `Enter a number from ${limits.min} to ${limits.max}.`}
        {note ? ` ${note}` : ''}
      </p>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span id={`${id}-preview`} className="block text-xs text-neutral-500">
            Preview
          </span>
          <Button
            type="button"
            variant="ghost"
            icon={previewShown ? FaEyeSlash : FaEye}
            onClick={() => setPreviewShown((shown) => !shown)}
          >
            {previewShown ? 'Mask' : 'Reveal'}
          </Button>
        </div>
        {/* Not yet a saved secret, but it may become one: kept out of session replays */}
        <output
          aria-labelledby={`${id}-preview`}
          className={clsx(
            // Three lines tall whatever it holds, so the dialog keeps its size as the value grows
            'ph-no-capture block h-20 overflow-y-auto break-all leading-5 rounded-md bg-zinc-200/70 px-2.5 py-2 font-mono text-xs text-zinc-900 ring-1 ring-inset ring-neutral-500/20 dark:bg-zinc-800/60 dark:text-zinc-100',
            !previewShown && 'text-security-disc select-none'
          )}
        >
          {preview.value}
        </output>
      </div>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="secondary"
          icon={FaArrowsRotate}
          onClick={() => setPreview(make())}
          disabled={!ready}
        >
          Regenerate
        </Button>
        <Button type="submit" variant="primary" icon={FaCheck} disabled={!ready}>
          {useLabel}
        </Button>
      </div>
    </form>
  )
}

/**
 * A menu item that fills one environment's value with a random one, in a chosen format. The value
 * is made in the browser and shown first, then handed to `onGenerate` like a typed one
 */
export const GenerateValueDialog = ({
  secretName,
  env,
  replaces,
  onGenerate,
  labelFrom = '2xl',
  size,
}: {
  secretName: string
  env: Partial<EnvironmentType>
  /** The value has something in it, which the generated one replaces */
  replaces: boolean
  onGenerate: (value: string) => void
  labelFrom?: LabelFrom
  size?: ButtonSize
}) => {
  const dialogRef = useRef<{ closeModal: () => void }>(null)

  return (
    <GenericDialog
      ref={dialogRef}
      title="Generate a random value"
      dialogTitle={
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-medium leading-6 text-zinc-800 dark:text-zinc-200">
            Generate a value for{' '}
            <span className="font-mono ph-no-capture break-all">{secretName || 'this key'}</span>
          </h3>
          <EnvLabel env={env} className="text-xs text-neutral-500" />
        </div>
      }
      size="sm"
      buttonVariant="menu"
      buttonContent={
        <>
          <span className={iconBoxClass(size)}>
            <FaWandMagicSparkles />
          </span>
          <span className={labelClass(labelFrom, size)}>Generate value</span>
        </>
      }
      buttonProps={{ tabIndex: -1, classString: 'min-w-0', size }}
      buttonWrapperClass="min-w-0"
    >
      <GeneratorForm
        note={replaces ? 'Replaces the current value.' : undefined}
        onUse={(value) => {
          onGenerate(value)
          dialogRef.current?.closeModal()
        }}
      />
    </GenericDialog>
  )
}

/**
 * Opened from the "New Secret" menu: a new secret whose value is generated. `onUse` is handed the
 * value shown and its format, from which every other environment's own value is made
 */
export const GenerateSecretDialog = forwardRef<
  { openModal: () => void },
  { envCount: number; onUse: (value: string, format: SecretFormat) => void }
>(function GenerateSecretDialog({ envCount, onUse }, ref) {
  const dialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  useImperativeHandle(ref, () => ({ openModal: () => dialogRef.current?.openModal() }))

  return (
    <GenericDialog ref={dialogRef} title="Generate a new secret" size="sm">
      <GeneratorForm
        note={envCount > 1 ? `Each of the ${envCount} environments shown gets its own value.` : ''}
        useLabel="Add secret"
        onUse={(value, format) => {
          onUse(value, format)
          dialogRef.current?.closeModal()
        }}
      />
    </GenericDialog>
  )
})
