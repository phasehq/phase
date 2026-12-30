import { ApiRotatingSecretHealthChoices, RotatingSecretType } from '@/apollo/graphql'
import { humanReadableDurationLong } from '@/utils/time'
import { useEffect, useState } from 'react'

const rotationStatus = (rs: RotatingSecretType, now: number) => {
  if (rs.health === ApiRotatingSecretHealthChoices.Failed)
    return { label: 'Rotation failed', tone: 'text-red-500' }
  if (!rs.isActive) return { label: 'Rotation paused', tone: 'text-neutral-500' }
  if (!rs.nextRotationAt) return null
  const remainingMs = new Date(rs.nextRotationAt).getTime() - now
  const remaining = humanReadableDurationLong(Math.floor(remainingMs / 1000))
  // While degraded, the next run is a backoff retry rather than a scheduled rotation
  if (rs.health === ApiRotatingSecretHealthChoices.Degraded)
    return {
      label: remainingMs <= 0 ? 'Retrying now' : `Last mint failed · Retrying in ${remaining}`,
      tone: 'text-amber-600 dark:text-amber-500',
    }
  return {
    label: remainingMs <= 0 ? 'Rotating now' : `Rotates in ${remaining}`,
    tone: 'text-emerald-600 dark:text-emerald-400',
  }
}

/** What a rotating secret is doing, e.g. "Rotates in 3 days", kept up to date by the minute */
export const useRotationStatus = (rotatingSecret: RotatingSecretType) => {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!rotatingSecret.isActive) return
    const id = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [rotatingSecret.isActive])

  return rotationStatus(rotatingSecret, now)
}
