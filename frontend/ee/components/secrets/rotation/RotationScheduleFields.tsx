'use client'

import { Button } from '@/components/common/Button'
import { Input } from '@/components/common/Input'
import { humanReadableDurationLong } from '@/utils/time'
import clsx from 'clsx'
import { useId } from 'react'

const INTERVAL_PRESETS = [
  { label: '1h', seconds: 3600 },
  { label: '24h', seconds: 86400 },
  { label: '7d', seconds: 604800 },
  { label: '30d', seconds: 2592000 },
  { label: '60d', seconds: 5184000 },
  { label: '120d', seconds: 10368000 },
]

const REVOCATION_DELAY_PRESETS = [
  { label: 'Instant', seconds: 0 },
  { label: '1min', seconds: 60 },
  { label: '5min', seconds: 300 },
  { label: '1h', seconds: 3600 },
  { label: '24h', seconds: 86400 },
  { label: '15d', seconds: 1296000 },
  { label: '30d', seconds: 2592000 },
]

const SecondsField = ({
  label,
  min,
  value,
  setValue,
  presets,
  hint,
  error,
}: {
  label: string
  min: number
  value: number
  setValue: (seconds: number) => void
  presets: { label: string; seconds: number }[]
  hint: string
  error?: string | false
}) => {
  const id = useId()

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <div className="w-48">
          <Input
            id={id}
            type="number"
            min={min}
            label={`${label} (seconds)`}
            required
            value={String(value)}
            setValue={(v) => setValue(Math.max(0, parseInt(v, 10) || 0))}
          />
        </div>
        <div className="flex flex-wrap items-center gap-1 py-1">
          {presets.map((preset) => (
            <Button
              key={preset.label}
              type="button"
              variant={value === preset.seconds ? 'secondary' : 'ghost'}
              onClick={() => setValue(preset.seconds)}
            >
              {preset.label}
            </Button>
          ))}
        </div>
      </div>
      <div className={clsx('text-2xs', error ? 'text-red-500' : 'text-neutral-500')}>
        {error || hint}
      </div>
    </div>
  )
}

export const RotationScheduleFields = ({
  providerName,
  minInterval,
  intervalSeconds,
  setIntervalSeconds,
  revocationDelaySeconds,
  setRevocationDelaySeconds,
}: {
  providerName: string
  minInterval: number
  intervalSeconds: number
  setIntervalSeconds: (seconds: number) => void
  revocationDelaySeconds: number
  setRevocationDelaySeconds: (seconds: number) => void
}) => {
  const minimum = `${providerName} needs at least ${humanReadableDurationLong(minInterval)}.`
  // "every hour", but "every 2 hours"
  const every = humanReadableDurationLong(intervalSeconds).replace(/^1 (\w+)$/, '$1')

  return (
    <>
      <SecondsField
        label="Rotation interval"
        min={minInterval}
        value={intervalSeconds}
        setValue={setIntervalSeconds}
        presets={INTERVAL_PRESETS}
        hint={`Rotates every ${every}.${minInterval > 60 ? ` ${minimum}` : ''}`}
        error={intervalSeconds < minInterval && minimum}
      />
      <SecondsField
        label="Revocation delay"
        min={0}
        value={revocationDelaySeconds}
        setValue={setRevocationDelaySeconds}
        presets={REVOCATION_DELAY_PRESETS}
        hint={
          revocationDelaySeconds === 0
            ? 'Revokes the old credential as soon as it is replaced.'
            : `Revokes the old credential ${humanReadableDurationLong(revocationDelaySeconds)} after it is replaced.`
        }
        error={
          revocationDelaySeconds >= intervalSeconds && 'Must be less than the rotation interval.'
        }
      />
    </>
  )
}
