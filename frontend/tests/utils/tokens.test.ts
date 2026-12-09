import {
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
      'MacBook Pro · Apple M3 Max · macOS 27.2.1 · Secure Enclave key · 0123456789abcdef'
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
    expect(deviceKeyKindLabel('secure_enclave')).toBe('Secure Enclave key')
    expect(deviceKeyKindLabel('software')).toBe('Software key')
    expect(deviceKeyKindLabel(null)).toBe('Software key')
  })
})
