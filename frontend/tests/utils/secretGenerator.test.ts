import WORDS from 'bip39/src/wordlists/english.json'

import {
  DEFAULT_SECRET_FORMAT,
  PASSWORD_SYMBOLS,
  MAX_SECRET_LENGTH,
  RandomBytes,
  SECRET_FORMAT_LABELS,
  SECRET_FORMAT_TYPES,
  SecretFormatType,
  generateSecretValue,
  hasFixedLength,
  normalizeSecretLength,
  parseSecretFormat,
  readLastSecretFormat,
  secretFormatLength,
  secretLengthLimits,
  writeLastSecretFormat,
} from '@/utils/secretGenerator'

const ALPHABETS: Record<SecretFormatType, RegExp> = {
  hex: /^[0-9a-f]*$/,
  alphanumeric: /^[a-zA-Z0-9]*$/,
  password: /^[a-zA-Z0-9!@#$%^&*()_+]*$/,
  base64: /^[A-Za-z0-9+/]*$/,
  base64url: /^[A-Za-z0-9_-]*$/,
  key128: /^[0-9a-f]*$/,
  key256: /^[0-9a-f]*$/,
  passphrase: /^[a-z]+(-[a-z]+)*$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
}

const SIZED: SecretFormatType[] = ['hex', 'alphanumeric', 'password', 'base64', 'base64url']

/** Hands out `bytes` in order, over and over, and counts the calls */
const feed = (bytes: number[]) => {
  let at = 0
  const random: RandomBytes & { calls: number[] } = Object.assign(
    (count: number) => {
      random.calls.push(count)
      return Uint8Array.from({ length: count }, () => bytes[at++ % bytes.length])
    },
    { calls: [] as number[] }
  )
  return random
}

describe('generateSecretValue', () => {
  it.each(SIZED)('%s: as many characters as asked for, from its alphabet', (type) => {
    for (const length of [1, 2, 3, 5, 31, 32, 33, 48, 64, 255, 1024]) {
      const value = generateSecretValue({ type, length })
      expect(value).toHaveLength(length)
      expect(value).toMatch(ALPHABETS[type])
    }
  })

  it.each([
    ['key128', 32],
    ['key256', 64],
  ] as const)('%s: always %i hex characters, whatever the length', (type, fixed) => {
    for (const length of [-1, 0, 1, 32, 500]) {
      const value = generateSecretValue({ type, length })
      expect(value).toHaveLength(fixed)
      expect(value).toMatch(ALPHABETS[type])
    }
  })

  it.each(SIZED)('%s: falls back to 32 characters for a length that is not one', (type) => {
    for (const length of [0, -5, NaN, Infinity])
      expect(generateSecretValue({ type, length })).toHaveLength(32)
  })

  describe('password', () => {
    const SET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' + PASSWORD_SYMBOLS

    it('draws from letters, digits and the symbols, none of which can end a quoted value', () => {
      expect(SET).toHaveLength(74)
      expect(PASSWORD_SYMBOLS).not.toMatch(/['"`\\\s{}]/)
      const value = generateSecretValue({ type: 'password', length: 1024 })
      for (const symbol of PASSWORD_SYMBOLS) expect(value).toContain(symbol)
    })

    it('throws away bytes that would favour some characters', () => {
      // 222 to 255 are past the last whole run of 74
      const random = feed([222, 255, 73, 240, 0])
      expect(generateSecretValue({ type: 'password', length: 2 }, random)).toBe('+a')
      expect(random.calls).toEqual([2, 2, 1])
    })

    it('gives every character the same share of all 256 bytes', () => {
      const counts = new Map<string, number>()
      const all = feed(Array.from({ length: 256 }, (_, byte) => byte))
      for (const char of generateSecretValue({ type: 'password', length: 222 }, all))
        counts.set(char, (counts.get(char) ?? 0) + 1)
      expect(counts.size).toBe(74)
      expect(new Set(counts.values())).toEqual(new Set([3]))
    })
  })

  describe('passphrase', () => {
    it('has as many words as asked for, all from the BIP39 English list', () => {
      for (const length of [3, 6, 12, 24]) {
        const words = generateSecretValue({ type: 'passphrase', length }).split('-')
        expect(words).toHaveLength(length)
        for (const word of words) expect(WORDS).toContain(word)
      }
    })

    it('falls back to 6 words for a length that is not one', () => {
      for (const length of [0, -2, NaN])
        expect(generateSecretValue({ type: 'passphrase', length }).split('-')).toHaveLength(6)
    })

    it('reads each word from two bytes, every word as likely as the next', () => {
      expect(WORDS).toHaveLength(2048)
      expect(65536 % WORDS.length).toBe(0)
      // 0x0000 is the first word, 0x07ff the last, 0x0800 the first again
      const random = feed([0x00, 0x00, 0x07, 0xff, 0x08, 0x00])
      expect(generateSecretValue({ type: 'passphrase', length: 3 }, random)).toBe(
        [WORDS[0], WORDS[2047], WORDS[0]].join('-')
      )
      expect(random.calls).toEqual([6])
    })

    it('is not a checksummed recovery phrase cut short: words can repeat', () => {
      expect(generateSecretValue({ type: 'passphrase', length: 4 }, feed([0, 5]))).toBe(
        Array(4).fill(WORDS[5]).join('-')
      )
    })
  })

  describe('uuid', () => {
    it('is a version 4 UUID, whatever the length', () => {
      for (const length of [0, 1, 36, 500])
        expect(generateSecretValue({ type: 'uuid', length })).toMatch(ALPHABETS.uuid)
    })

    it('sets the version and variant bits over the random bytes', () => {
      expect(generateSecretValue({ type: 'uuid', length: 0 }, feed([0xff]))).toBe(
        'ffffffff-ffff-4fff-bfff-ffffffffffff'
      )
      expect(generateSecretValue({ type: 'uuid', length: 0 }, feed([0x00]))).toBe(
        '00000000-0000-4000-8000-000000000000'
      )
    })
  })

  it('takes a length with a fraction as its whole part', () => {
    expect(generateSecretValue({ type: 'hex', length: 10.9 })).toHaveLength(10)
  })

  it('gives a different value each time', () => {
    const values = new Set(
      Array.from({ length: 50 }, () => generateSecretValue({ type: 'alphanumeric', length: 32 }))
    )
    expect(values.size).toBe(50)
  })

  it('reads its bytes from crypto.getRandomValues', () => {
    const spy = jest.spyOn(globalThis.crypto, 'getRandomValues')
    const mathRandom = jest.spyOn(Math, 'random')
    for (const type of SECRET_FORMAT_TYPES) generateSecretValue({ type, length: 16 })
    expect(spy).toHaveBeenCalled()
    expect(mathRandom).not.toHaveBeenCalled()
    spy.mockRestore()
    mathRandom.mockRestore()
  })

  it('fills a long value in chunks the browser allows', () => {
    const spy = jest.spyOn(globalThis.crypto, 'getRandomValues')
    expect(generateSecretValue({ type: 'base64', length: 200_000 })).toHaveLength(200_000)
    for (const [chunk] of spy.mock.calls)
      expect((chunk as Uint8Array).length).toBeLessThanOrEqual(65536)
    spy.mockRestore()
  })

  describe('with a known source', () => {
    it('writes hex in lower case, two characters a byte', () => {
      expect(generateSecretValue({ type: 'hex', length: 6 }, feed([0xab, 0x0c, 0xff]))).toBe(
        'ab0cff'
      )
      // An odd length drops the last half byte
      expect(generateSecretValue({ type: 'hex', length: 5 }, feed([0xab, 0x0c, 0xff]))).toBe(
        'ab0cf'
      )
      expect(generateSecretValue({ type: 'key128', length: 4 }, feed([0xde, 0xad]))).toBe(
        'dead'.repeat(8)
      )
    })

    it('cuts base64 to the length, so it has no padding', () => {
      // 0xfb 0xff 0xbf is "+/+/" in base64
      const bytes = [0xfb, 0xff, 0xbf]
      expect(generateSecretValue({ type: 'base64', length: 4 }, feed(bytes))).toBe('+/+/')
      expect(generateSecretValue({ type: 'base64url', length: 4 }, feed(bytes))).toBe('-_-_')
      expect(generateSecretValue({ type: 'base64', length: 5 }, feed(bytes))).toBe('+/+/+')
      expect(generateSecretValue({ type: 'base64', length: 2 }, feed(bytes))).toBe('+/')
    })

    it('maps alphanumeric bytes onto a-z, A-Z, 0-9 in order', () => {
      expect(generateSecretValue({ type: 'alphanumeric', length: 4 }, feed([0, 25, 26, 61]))).toBe(
        'azA9'
      )
    })

    it('throws away bytes that would favour some characters', () => {
      // 248 to 255 are past the last whole run of 62: used, they would land on a to h
      const random = feed([248, 255, 250, 1, 249, 62])
      expect(generateSecretValue({ type: 'alphanumeric', length: 2 }, random)).toBe('ba')
      // It asked again for what it threw away
      expect(random.calls).toEqual([2, 2, 1, 1])
    })

    it('gives every alphanumeric character the same share of all 256 bytes', () => {
      const counts = new Map<string, number>()
      // Each byte once, a character at a time, so a rejected byte is simply replaced by the next
      const all = feed(Array.from({ length: 256 }, (_, byte) => byte))
      const value = generateSecretValue({ type: 'alphanumeric', length: 248 }, all)
      for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1)
      expect(counts.size).toBe(62)
      expect(new Set(counts.values())).toEqual(new Set([4]))
    })
  })
})

describe('a format', () => {
  it('has a label for every type', () => {
    for (const type of SECRET_FORMAT_TYPES) expect(SECRET_FORMAT_LABELS[type].label).toBeTruthy()
  })

  it('knows its length before generating', () => {
    expect(secretFormatLength({ type: 'hex', length: 48 })).toBe(48)
    expect(secretFormatLength({ type: 'hex', length: 0 })).toBe(32)
    expect(secretFormatLength({ type: 'key128', length: 48 })).toBe(32)
    expect(secretFormatLength({ type: 'key256', length: 48 })).toBe(64)
    expect(hasFixedLength('key128')).toBe(true)
    expect(hasFixedLength('key256')).toBe(true)
    expect(hasFixedLength('hex')).toBe(false)
    expect(hasFixedLength('uuid')).toBe(true)
    expect(secretFormatLength({ type: 'uuid', length: 5 })).toBe(36)
    expect(hasFixedLength('passphrase')).toBe(false)
    expect(secretFormatLength({ type: 'passphrase', length: 8 })).toBe(8)
    expect(secretFormatLength({ type: 'passphrase', length: 0 })).toBe(6)
    expect(secretLengthLimits('passphrase')).toMatchObject({ min: 3, max: 24, unit: 'words' })
    expect(secretLengthLimits('hex')).toMatchObject({ min: 1, max: 1024, unit: 'characters' })
    expect(normalizeSecretLength(-3)).toBe(32)
  })

  it('reads back from storage only what is a format', () => {
    expect(parseSecretFormat({ type: 'hex', length: 48 })).toEqual({ type: 'hex', length: 48 })
    expect(parseSecretFormat({ type: 'hex', length: 99999 })).toEqual({
      type: 'hex',
      length: MAX_SECRET_LENGTH,
    })
    expect(parseSecretFormat({ type: 'hex', length: '48' })).toEqual({ type: 'hex', length: 32 })
    expect(parseSecretFormat({ type: 'passphrase', length: 500 })).toEqual({
      type: 'passphrase',
      length: 24,
    })
    expect(parseSecretFormat({ type: 'passphrase', length: 1 })).toEqual({
      type: 'passphrase',
      length: 3,
    })
    expect(parseSecretFormat({ type: 'rot13', length: 8 })).toEqual(DEFAULT_SECRET_FORMAT)
    expect(parseSecretFormat(null)).toEqual(DEFAULT_SECRET_FORMAT)
    expect(parseSecretFormat('hex')).toEqual(DEFAULT_SECRET_FORMAT)
  })

  it('is remembered across visits', () => {
    window.localStorage.clear()
    expect(readLastSecretFormat()).toEqual(DEFAULT_SECRET_FORMAT)
    writeLastSecretFormat({ type: 'base64url', length: 20 })
    expect(readLastSecretFormat()).toEqual({ type: 'base64url', length: 20 })
    window.localStorage.setItem('phase-secret-generator-format', '{not json')
    expect(readLastSecretFormat()).toEqual(DEFAULT_SECRET_FORMAT)
  })
})
