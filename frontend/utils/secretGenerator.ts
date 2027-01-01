import WORDS from 'bip39/src/wordlists/english.json'

/** The formats of `phase secrets create --random`, with the same output rules, then the editor's own */
export const SECRET_FORMAT_TYPES = [
  'hex',
  'alphanumeric',
  'password',
  'base64',
  'base64url',
  'key128',
  'key256',
  'passphrase',
  'uuid',
] as const

export type SecretFormatType = (typeof SECRET_FORMAT_TYPES)[number]

/** A format to generate a value in. Plain data, so it can be stored and generated from again */
export type SecretFormat = {
  type: SecretFormatType
  /** In characters, or words for a passphrase. Ignored by the formats with a fixed length */
  length: number
}

export const DEFAULT_SECRET_LENGTH = 32
/** The editor's own limit: the CLI has none */
export const MAX_SECRET_LENGTH = 1024

export const DEFAULT_SECRET_FORMAT: SecretFormat = {
  type: 'alphanumeric',
  length: DEFAULT_SECRET_LENGTH,
}

/** Characters in the value of a format that takes no length */
const FIXED_LENGTHS: Partial<Record<SecretFormatType, number>> = {
  key128: 32,
  key256: 64,
  uuid: 36,
}

export const PASSPHRASE_SEPARATOR = '-'
// Each word is one of 2048
export const PASSPHRASE_BITS_PER_WORD = 11

export type SecretLengthLimits = {
  min: number
  max: number
  /** Used for a length that isn't one */
  fallback: number
  unit: 'characters' | 'words'
}

/** What the editor takes as a format's length */
export const secretLengthLimits = (type: SecretFormatType): SecretLengthLimits =>
  type === 'passphrase'
    ? { min: 3, max: 24, fallback: 6, unit: 'words' }
    : { min: 1, max: MAX_SECRET_LENGTH, fallback: DEFAULT_SECRET_LENGTH, unit: 'characters' }

export const SECRET_FORMAT_LABELS: Record<SecretFormatType, { label: string; hint: string }> = {
  hex: { label: 'Hex', hint: 'Lower-case hex characters' },
  alphanumeric: { label: 'Alphanumeric', hint: 'Letters and digits' },
  password: { label: 'Password', hint: 'Letters, digits and symbols' },
  base64: { label: 'Base64', hint: 'Base64 characters, no padding' },
  base64url: { label: 'Base64 URL-safe', hint: 'URL-safe Base64 characters, no padding' },
  key128: { label: '128-bit key', hint: '16 random bytes as 32 hex characters' },
  key256: { label: '256-bit key', hint: '32 random bytes as 64 hex characters' },
  passphrase: { label: 'Passphrase', hint: 'Random words joined by hyphens' },
  uuid: { label: 'UUID', hint: 'A random (version 4) UUID' },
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

/** A length as the CLI reads it: whole, and the default when it is zero or less (or no number at all) */
export const normalizeSecretLength = (length: number, fallback = DEFAULT_SECRET_LENGTH) => {
  const whole = Math.floor(length)
  return Number.isFinite(whole) && whole > 0 ? whole : fallback
}

/** How many characters a format's value has, or words for a passphrase */
export const secretFormatLength = ({ type, length }: SecretFormat) =>
  FIXED_LENGTHS[type] ?? normalizeSecretLength(length, secretLengthLimits(type).fallback)

/** A stored format read back: anything that isn't one reads as the default */
export const parseSecretFormat = (stored: unknown): SecretFormat => {
  if (typeof stored !== 'object' || stored === null) return DEFAULT_SECRET_FORMAT
  const { type, length } = stored as Record<string, unknown>
  if (!isSecretFormatType(type)) return DEFAULT_SECRET_FORMAT
  const { min, max, fallback } = secretLengthLimits(type)
  const whole = normalizeSecretLength(typeof length === 'number' ? length : NaN, fallback)
  return { type, length: Math.min(Math.max(whole, min), max) }
}

const HEX = '0123456789abcdef'
const ALPHANUMERIC = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
// No quote, space, backslash or brace: nothing that ends a quoted value or reads as a ${reference}
export const PASSWORD_SYMBOLS = '!@#$%^&*()_+'

const hex = (length: number, random: RandomBytes) => {
  let out = ''
  for (const byte of random(Math.ceil(length / 2))) out += HEX[byte >> 4] + HEX[byte & 15]
  return out.slice(0, length)
}

/** `length` characters of `charset`, each as likely as the next */
const fromCharset = (charset: string, length: number, random: RandomBytes) => {
  // Bytes past the last whole run of the set would favour its first characters: they are dropped
  const limit = 256 - (256 % charset.length)
  let out = ''
  while (out.length < length) {
    for (const byte of random(length - out.length)) {
      if (byte < limit) out += charset[byte % charset.length]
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

const passphrase = (words: number, random: RandomBytes) => {
  const bytes = random(words * 2)
  // 2048 words divide the 65536 values of two bytes evenly: every word is as likely
  return Array.from(
    { length: words },
    (_, at) => WORDS[((bytes[at * 2] << 8) | bytes[at * 2 + 1]) % WORDS.length]
  ).join(PASSPHRASE_SEPARATOR)
}

const uuid = (random: RandomBytes) => {
  const bytes = random(16)
  // Version 4, RFC 4122 variant
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const digits = Array.from(bytes, (byte) => HEX[byte >> 4] + HEX[byte & 15]).join('')
  return [8, 12, 16, 20].reduceRight((out, at) => `${out.slice(0, at)}-${out.slice(at)}`, digits)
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
      return fromCharset(ALPHANUMERIC, length, random)
    case 'password':
      return fromCharset(ALPHANUMERIC + PASSWORD_SYMBOLS, length, random)
    case 'base64':
      return base64(length, random, false)
    case 'base64url':
      return base64(length, random, true)
    case 'passphrase':
      return passphrase(length, random)
    case 'uuid':
      return uuid(random)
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
