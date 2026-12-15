import {
  capTokenName,
  deviceKeyKindLabel,
  deviceSystemLine,
  pinnedDeviceDetail,
  pinnedDeviceLabel,
} from '@/utils/tokens'

const device = {
  id: 'device-1',
  name: "Nimish's MacBook Pro",
  kind: 'laptop',
  model: 'MacBook Pro',
  chip: 'Apple M3 Max',
  os: 'macOS',
  osVersion: '27.2.1',
  keyKind: 'secure_enclave',
  fingerprint: '0123456789abcdef',
}

describe('a token pinned to a device', () => {
  test('says which device on the token lists', () => {
    expect(pinnedDeviceLabel(device)).toBe("Pinned to Nimish's MacBook Pro")
  })

  test('a token that is not pinned has no such field', () => {
    expect(pinnedDeviceLabel(null)).toBeNull()
    expect(pinnedDeviceLabel(undefined)).toBeNull()
  })

  test('a device without a name is still named', () => {
    expect(pinnedDeviceLabel({ name: '  ' })).toBe('Pinned to a device')
  })

  test('the rest of the device is in the tooltip', () => {
    expect(pinnedDeviceDetail(device)).toBe(
      'MacBook Pro · Apple M3 Max · macOS 27.2.1 · Secure Enclave key (reported by the CLI) · ' +
        '0123456789abcdef'
    )
  })

  test('what the CLI did not send is left out', () => {
    expect(pinnedDeviceDetail({ name: 'ci-runner', os: 'Ubuntu', keyKind: 'software' })).toBe(
      'Ubuntu · Software key'
    )
    expect(deviceSystemLine({ model: '', chip: null, os: ' ', osVersion: '24.04' })).toEqual([
      '24.04',
    ])
    expect(deviceSystemLine({})).toEqual([])
  })

  test('names the two kinds of device key', () => {
    // The CLI's own word for it: nothing proves where the key is kept
    expect(deviceKeyKindLabel('secure_enclave')).toBe('Secure Enclave key (reported by the CLI)')
    expect(deviceKeyKindLabel('software')).toBe('Software key')
    expect(deviceKeyKindLabel(null)).toBe('Software key')
  })
})

describe('capTokenName', () => {
  const rocket = '\u{1F680}'

  test('cuts a long name to 64 characters', () => {
    expect(capTokenName('x'.repeat(70))).toBe('x'.repeat(64))
  })

  test('never leaves half of a pair at the end', () => {
    // 'a' and 33 rockets are 67 UTF-16 units: the 64th is the first half of a rocket
    const capped = capTokenName('a' + rocket.repeat(33))
    expect(capped).toBe('a' + rocket.repeat(31))
    expect(capped.length).toBe(63)
    expect(() => encodeURIComponent(capped)).not.toThrow()
  })

  test('leaves a name that fits alone, also one that ends in a whole pair', () => {
    expect(capTokenName('nimish@build-box')).toBe('nimish@build-box')
    expect(capTokenName('x'.repeat(62) + rocket)).toBe('x'.repeat(62) + rocket)
    expect(capTokenName('')).toBe('')
  })

  test('takes another limit', () => {
    expect(capTokenName('abcdef', 3)).toBe('abc')
    expect(capTokenName('ab' + rocket, 3)).toBe('ab')
  })
})
