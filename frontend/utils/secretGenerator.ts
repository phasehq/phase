/** The formats of `phase secrets create --random`, with the same output rules */
export const SECRET_FORMAT_TYPES = [
  'hex',
  'alphanumeric',
  'base64',
  'base64url',
  'key128',
  'key256',
] as const

export type SecretFormatType = (typeof SECRET_FORMAT_TYPES)[number]

/** A format to generate a value in. Plain data, so it can be stored and generated from again */
export type SecretFormat = {
  type: SecretFormatType
  /** Ignored by the key formats, which have a fixed length */
  length: number
}

export const DEFAULT_SECRET_LENGTH = 32
/** The editor's own limit: the CLI has none */
export const MAX_SECRET_LENGTH = 1024

export const DEFAULT_SECRET_FORMAT: SecretFormat = {
  type: 'alphanumeric',
  length: DEFAULT_SECRET_LENGTH,
}

/** Characters in a key format's value, whatever length is asked for */
const FIXED_LENGTHS: Partial<Record<SecretFormatType, number>> = { key128: 32, key256: 64 }

export const SECRET_FORMAT_LABELS: Record<SecretFormatType, { label: string; hint: string }> = {
  hex: { label: 'Hex', hint: 'Lower-case hex characters' },
  alphanumeric: { label: 'Alphanumeric', hint: 'Letters and digits' },
  base64: { label: 'Base64', hint: 'Base64 characters, no padding' },
  base64url: { label: 'Base64 URL', hint: 'URL-safe Base64 characters, no padding' },
  key128: { label: '128-bit key', hint: '16 random bytes as 32 hex characters' },
  key256: { label: '256-bit key', hint: '32 random bytes as 64 hex characters' },
}

export type RandomBytes = (count: number) => Uint8Array

// getRandomValues fills at most 65536 bytes a call
const QUOTA = 65536

const cryptoRandomBytes: RandomBytes = (count) => {
  const bytes = new Uint8Array(count)
  for (let at = 0; at < count; at += QUOTA)
    globalThis.crypto.getRandomValues(bytes.subarray(at, Math.min(at + QUOTA, count)))
  return bytes
}

export const isSecretFormatType = (value: unknown): value is SecretFormatType =>
  SECRET_FORMAT_TYPES.includes(value as SecretFormatType)

export const hasFixedLength = (type: SecretFormatType) => type in FIXED_LENGTHS

/** A length as the CLI reads it: whole, and 32 when it is zero or less (or no number at all) */
export const normalizeSecretLength = (length: number) => {
  const whole = Math.floor(length)
  return Number.isFinite(whole) && whole > 0 ? whole : DEFAULT_SECRET_LENGTH
}

/** How many characters a format's value has */
export const secretFormatLength = ({ type, length }: SecretFormat) =>
  FIXED_LENGTHS[type] ?? normalizeSecretLength(length)

/** A stored format read back: anything that isn't one reads as the default */
export const parseSecretFormat = (stored: unknown): SecretFormat => {
  if (typeof stored !== 'object' || stored === null) return DEFAULT_SECRET_FORMAT
  const { type, length } = stored as Record<string, unknown>
  if (!isSecretFormatType(type)) return DEFAULT_SECRET_FORMAT
  return {
    type,
    length: Math.min(
      normalizeSecretLength(typeof length === 'number' ? length : NaN),
      MAX_SECRET_LENGTH
    ),
  }
}

const HEX = '0123456789abcdef'
const ALPHANUMERIC = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
// The largest multiple of 62 a byte can hold: bytes from here up would favour the first characters
const ALPHANUMERIC_LIMIT = 256 - (256 % ALPHANUMERIC.length)

const hex = (length: number, random: RandomBytes) => {
  let out = ''
  for (const byte of random(Math.ceil(length / 2))) out += HEX[byte >> 4] + HEX[byte & 15]
  return out.slice(0, length)
}

const alphanumeric = (length: number, random: RandomBytes) => {
  let out = ''
  while (out.length < length) {
    for (const byte of random(length - out.length)) {
      if (byte < ALPHANUMERIC_LIMIT) out += ALPHANUMERIC[byte % ALPHANUMERIC.length]
    }
  }
  return out
}

const base64 = (length: number, random: RandomBytes, urlSafe: boolean) => {
  // The first `length` characters encode this many bytes
  let binary = ''
  for (const byte of random(Math.ceil((length * 3) / 4))) binary += String.fromCharCode(byte)
  const encoded = btoa(binary).slice(0, length)
  return urlSafe ? encoded.replace(/\+/g, '-').replace(/\//g, '_') : encoded
}

/**
 * A random value in `format`, from the browser's CSPRNG. `random` is for tests
 */
export const generateSecretValue = (
  format: SecretFormat,
  random: RandomBytes = cryptoRandomBytes
): string => {
  const length = secretFormatLength(format)
  switch (format.type) {
    case 'hex':
    case 'key128':
    case 'key256':
      return hex(length, random)
    case 'alphanumeric':
      return alphanumeric(length, random)
    case 'base64':
      return base64(length, random, false)
    case 'base64url':
      return base64(length, random, true)
  }
}

const STORAGE_KEY = 'phase-secret-generator-format'

/** The format last generated with in this browser */
export const readLastSecretFormat = (): SecretFormat => {
  try {
    return parseSecretFormat(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null'))
  } catch {
    return DEFAULT_SECRET_FORMAT
  }
}

export const writeLastSecretFormat = (format: SecretFormat) => {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(format))
  } catch {
    // Storage can be full or blocked; the next visit then starts from the default format
  }
}
