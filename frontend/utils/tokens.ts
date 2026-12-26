import { getUnixTimeStampinFuture } from './time'

export interface ExpiryOptionT {
  name: string
  getExpiry: () => number | null
}

export const tokenExpiryOptions: ExpiryOptionT[] = [
  {
    name: 'Never',
    getExpiry: () => null,
  },
  {
    name: '7 days',
    getExpiry: () => getUnixTimeStampinFuture(7),
  },
  {
    name: '30 days',
    getExpiry: () => getUnixTimeStampinFuture(30),
  },
  {
    name: '60 days',
    getExpiry: () => getUnixTimeStampinFuture(60),
  },
  {
    name: '90 days',
    getExpiry: () => getUnixTimeStampinFuture(90),
  },
]

export const humanReadableExpiry = (expiryOption: ExpiryOptionT) =>
  expiryOption.getExpiry() === null
    ? 'This token will never expire.'
    : `This token will expire on ${new Date(expiryOption.getExpiry()!).toLocaleDateString()}.`

export const compareExpiryOptions = (a: ExpiryOptionT, b: ExpiryOptionT) => {
  return a.getExpiry() === b.getExpiry()
}

// A token made by a CLI login can be pinned to the device the CLI runs on: the backend then
// accepts it only with a proof signed by that device's key.

/** `value` cut to `max` UTF-16 units, without the first half of a pair the cut would split. */
export const capTokenName = (value: string, max = 64): string =>
  value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')

export interface TokenDeviceT {
  name: string
  model?: string | null
  chip?: string | null
  os?: string | null
  osVersion?: string | null
  keyKind?: string | null
  fingerprint?: string | null
}

const trimmed = (value: string | null | undefined) => (value ?? '').trim()

// The CLI says which kind of key it holds; nothing proves the key is in hardware.
export const deviceKeyKindLabel = (keyKind: string | null | undefined): string =>
  keyKind === 'secure_enclave' ? 'Secure Enclave key (reported by the CLI)' : 'Software key'

/** What is known of a machine, most general first: model, chip, then system and version. */
export const deviceSystemLine = (device: {
  model?: string | null
  chip?: string | null
  os?: string | null
  osVersion?: string | null
}): string[] =>
  [
    trimmed(device.model),
    trimmed(device.chip),
    [trimmed(device.os), trimmed(device.osVersion)].filter(Boolean).join(' '),
  ].filter(Boolean)

/** The token lists' field for a token that only works from one device. */
export const pinnedDeviceLabel = (device: TokenDeviceT | null | undefined): string | null =>
  device ? `Pinned to ${trimmed(device.name) || 'a device'}` : null

/** The rest of what is known about that device, for the field's tooltip. */
export const pinnedDeviceDetail = (device: TokenDeviceT): string =>
  [...deviceSystemLine(device), deviceKeyKindLabel(device.keyKind), trimmed(device.fingerprint)]
    .filter(Boolean)
    .join(' · ')
