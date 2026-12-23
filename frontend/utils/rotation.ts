import {
  ApiRotatingSecretCredentialStatusChoices as CredentialStatus,
  RotatingSecretType,
} from '@/apollo/graphql'

/**
 * What a provider that takes minutes to apply changes is still doing: adding the new
 * credential, or removing the old one it was asked to revoke
 */
export const applyingChange = (
  rotatingSecret: Pick<RotatingSecretType, 'credentials'>
): 'adding' | 'removing' | null => {
  const has = (status: CredentialStatus, accepted = false) =>
    rotatingSecret.credentials?.some((c) => c?.status === status && (!accepted || c.revokedAt))
  if (has(CredentialStatus.Pending)) return 'adding'
  return has(CredentialStatus.Revoking, true) ? 'removing' : null
}

export interface RotationConfigField {
  id: string
  label: string
  required?: boolean
  field_type?: string
  default?: unknown
  help_text?: string
  help_url?: string
  pattern?: string
  choices?: string[]
  choice_labels?: Record<string, string>
  resource_type?: string
  depends_on?: string[]
  visible_when?: Record<string, string[]>
  // A mode field that also lists resources: picking one sets the mode to
  // `value` and stores the resource in `field`. A name typed for a new one
  // fills `new_fields`.
  picks?: { field: string; value: string; new_fields?: string[] }
  masked?: boolean
}

export const pickedFieldIds = (fields: RotationConfigField[]): Set<string> =>
  new Set(fields.flatMap((f) => (f.picks?.field ? [f.picks.field] : [])))

export const fieldApplies = (
  field: RotationConfigField,
  config: Record<string, unknown>
): boolean =>
  Object.entries(field.visible_when ?? {}).every(([other, values]) =>
    values.includes(String(config[other] ?? ''))
  )

/**
 * Short fields sit in pairs. Long ones, and the first of an odd run of short ones, take a
 * whole row
 */
export const wideFieldIds = (fields: RotationConfigField[]): Set<string> => {
  const wide = new Set<string>()
  let run: string[] = []
  const endRun = () => {
    if (run.length % 2) wide.add(run[0])
    run = []
  }
  fields.forEach((f) => {
    const isLong =
      f.field_type === 'json' ||
      f.field_type === 'bool' ||
      (f.field_type === 'list' && !f.resource_type)
    if (!isLong) return run.push(f.id)
    endRun()
    wide.add(f.id)
  })
  endRun()
  return wide
}

export const isConfigValueMissing = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (typeof value === 'string' && value.trim() === '') ||
  (Array.isArray(value) && value.length === 0)

export const findMissingRequiredField = (
  config: Record<string, unknown>,
  fields: RotationConfigField[]
): RotationConfigField | undefined =>
  fields.find((f) => f.required && fieldApplies(f, config) && isConfigValueMissing(config[f.id]))

export const findInvalidJsonField = (
  config: Record<string, unknown>,
  fields: RotationConfigField[]
): RotationConfigField | undefined =>
  fields.find((f) => {
    if (f.field_type !== 'json' || !fieldApplies(f, config)) return false
    const raw = config[f.id]
    if (typeof raw !== 'string' || raw.trim() === '') return false
    try {
      JSON.parse(raw)
      return false
    } catch {
      return true
    }
  })

// Coerce only at submit so trailing commas / "5." don't get eaten mid-typing.
export const coerceConfigForSubmit = (
  input: Record<string, unknown>,
  fields: RotationConfigField[]
): Record<string, unknown> => {
  const types = new Map(fields.map((f) => [f.id, f.field_type ?? 'string']))
  const hidden = new Set(fields.filter((f) => !fieldApplies(f, input)).map((f) => f.id))
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(input)) {
    if (hidden.has(key)) continue
    if (typeof raw !== 'string') {
      out[key] = raw
      continue
    }
    const trimmed = raw.trim()
    const fieldType = types.get(key)
    if (fieldType === 'list') {
      out[key] = trimmed
        ? trimmed
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : []
      continue
    }
    if (fieldType === 'int') {
      if (trimmed === '') continue
      const n = Number(trimmed)
      out[key] = Number.isFinite(n) ? n : raw
      continue
    }
    if (fieldType === 'json') {
      if (trimmed === '') continue
      try {
        out[key] = JSON.parse(trimmed)
      } catch {
        out[key] = raw
      }
      continue
    }
    out[key] = raw
  }
  return out
}

export const configFieldDisplayValue = (field: RotationConfigField, value: unknown): string => {
  if (value === undefined || value === null) return ''
  if (field.field_type === 'json' && typeof value !== 'string')
    return JSON.stringify(value, null, 2)
  if (Array.isArray(value)) return value.join(', ')
  return String(value)
}
