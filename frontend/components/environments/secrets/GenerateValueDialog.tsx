import { EnvironmentType } from '@/apollo/graphql'
import { FormEvent, useId, useRef, useState } from 'react'
import { FaWandMagicSparkles } from 'react-icons/fa6'
import { AgentSelect } from '@/components/agents/AgentSelect'
import { Button, ButtonSize } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import { Input } from '@/components/common/Input'
import {
  MAX_SECRET_LENGTH,
  SECRET_FORMAT_LABELS,
  SECRET_FORMAT_TYPES,
  SecretFormat,
  generateSecretValue,
  hasFixedLength,
  isSecretFormatType,
  normalizeSecretLength,
  readLastSecretFormat,
  secretFormatLength,
  writeLastSecretFormat,
} from '@/utils/secretGenerator'
import { EnvLabel } from './EnvLabel'
import { LabelFrom, iconBoxClass, labelClass } from './menuLabels'

const FORMAT_OPTIONS = SECRET_FORMAT_TYPES.map((type) => ({
  value: type,
  label: SECRET_FORMAT_LABELS[type].label,
}))

/** The format picker and length. Mounted while the dialog is open, so it reads storage then */
const GeneratorForm = ({
  replaces,
  onGenerate,
}: {
  replaces: boolean
  onGenerate: (value: string) => void
}) => {
  const id = useId()
  const [initial] = useState(readLastSecretFormat)
  const [type, setType] = useState(initial.type)
  const [length, setLength] = useState(String(initial.length))

  const fixed = hasFixedLength(type)
  const typed = Number(length)
  const lengthValid = Number.isInteger(typed) && typed >= 1 && typed <= MAX_SECRET_LENGTH
  const format: SecretFormat = { type, length: lengthValid ? typed : normalizeSecretLength(NaN) }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!fixed && !lengthValid) return
    writeLastSecretFormat(format)
    onGenerate(generateSecretValue(format))
  }

  return (
    <form className="space-y-4 pt-4" onSubmit={submit}>
      <div className="grid grid-cols-3 items-start gap-3">
        <div className="col-span-2 space-y-2">
          <label htmlFor={`${id}-format`} className="block text-xs text-neutral-500">
            Format
          </label>
          <AgentSelect
            id={`${id}-format`}
            value={type}
            onChange={(next) => isSecretFormatType(next) && setType(next)}
            options={FORMAT_OPTIONS}
          />
        </div>
        <Input
          id={`${id}-length`}
          label="Length"
          labelClassName="!mb-0"
          // As tall as the format picker beside it
          className="py-[7px]"
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_SECRET_LENGTH}
          step={1}
          // A key format shows the length it always has
          value={fixed ? String(secretFormatLength(format)) : length}
          setValue={setLength}
          disabled={fixed}
          aria-invalid={!fixed && !lengthValid}
        />
      </div>
      <p className="text-xs text-neutral-500">
        {fixed || lengthValid
          ? `${SECRET_FORMAT_LABELS[type].hint}.`
          : `Enter a length from 1 to ${MAX_SECRET_LENGTH}.`}{' '}
        {replaces ? 'Replaces the current value. ' : ''}Nothing is saved until you deploy.
      </p>
      <div className="flex justify-end">
        <Button
          type="submit"
          variant="primary"
          icon={FaWandMagicSparkles}
          disabled={!fixed && !lengthValid}
        >
          Generate
        </Button>
      </div>
    </form>
  )
}

/**
 * A menu item that fills one environment's value with a random one, in a chosen format. The value
 * is made in the browser and handed to `onGenerate` like a typed one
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
        replaces={replaces}
        onGenerate={(value) => {
          onGenerate(value)
          dialogRef.current?.closeModal()
        }}
      />
    </GenericDialog>
  )
}
