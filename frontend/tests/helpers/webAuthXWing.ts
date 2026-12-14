import _sodium from 'libsodium-wrappers-sumo'
import { WEBAUTH_SEAL_PREFIX, WebAuthSealedField, webAuthSealContext } from '@/utils/webAuthV2'

/**
 * The vector the Console, the backend and the CLI all test against: the key pair in libsodium's
 * own X-Wing test (seed 00 01 02 ... 1f), with the link key and the code for it.
 */
export const VECTOR_LINK_KEY = '3153bedde9d5e8406a7874c46d5f58f1706fcf133b8975b20c35319dfd540157'
export const VECTOR_VERIFICATION_CODE = '20F9-A7C3'

export const VECTOR_SESSION_ID = 'Zk3vN0qXh2s8Jc4LwP1tQg'

export interface LoginKeyPair {
  /** The X-Wing public key, lowercase hex: what the CLI sends when it opens a request. */
  publicKey: string
  /** What only the CLI holds. */
  privateKey: Uint8Array
  /** The BLAKE2b-256 hash of the public key, lowercase hex: what the link carries. */
  linkKey: string
}

const keyPairFrom = (pair: { publicKey: Uint8Array; privateKey: Uint8Array }): LoginKeyPair => ({
  publicKey: _sodium.to_hex(pair.publicKey),
  privateKey: pair.privateKey,
  linkKey: _sodium.to_hex(_sodium.crypto_generichash(32, pair.publicKey, null)),
})

export const vectorKeyPair = async (): Promise<LoginKeyPair> => {
  await _sodium.ready
  return keyPairFrom(_sodium.crypto_kem_seed_keypair(Uint8Array.from({ length: 32 }, (_, i) => i)))
}

/** A new key pair, as the CLI makes one for each login. */
export const newLoginKeyPair = async (): Promise<LoginKeyPair> => {
  await _sodium.ready
  return keyPairFrom(_sodium.crypto_kem_keypair())
}

/**
 * Open a sealed value the way the CLI does. The page never opens anything: this is the CLI's
 * half, here so the tests can read what the page sealed.
 */
export const openSealedForLogin = async (
  sealed: string,
  privateKey: Uint8Array,
  sessionId: string,
  field: WebAuthSealedField
): Promise<string> => {
  await _sodium.ready
  const sodium = _sodium
  if (!sealed.startsWith(WEBAUTH_SEAL_PREFIX)) throw new Error('not a sealed value')
  const raw = sodium.from_base64(
    sealed.slice(WEBAUTH_SEAL_PREFIX.length),
    sodium.base64_variants.ORIGINAL
  )
  const ciphertextEnd = sodium.crypto_kem_CIPHERTEXTBYTES
  const nonceEnd = ciphertextEnd + sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES
  const sharedSecret = sodium.crypto_kem_dec(raw.slice(0, ciphertextEnd), privateKey)
  const key = sodium.crypto_generichash(32, webAuthSealContext(sessionId, field), sharedSecret)
  return sodium.to_string(
    sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      raw.slice(nonceEnd),
      null,
      raw.slice(ciphertextEnd, nonceEnd),
      key
    )
  )
}

/**
 * Values the CLI's own Go code sealed to the vector key, for the request VECTOR_SESSION_ID.
 * libsodium opening them shows the two sides agree on X-Wing and on the sealing around it.
 */
export const SEALED_BY_THE_CLI = {
  pss: {
    plaintext:
      'pss_user:v1:1111111111111111111111111111111111111111111111111111111111111111:made-by-the-cli-side',
    sealed:
      'ph:xw1:VLZA6Dk3/6lEBPful3ysf0xqx5SyhR5eFO55S71SjvNc9aXXJZuFRSnt7bPOjw7SnMOgSQW+vSORpWxGToAbawbQ0pnasaoH/4v8vOqUVZNpaIoyDxRfF4HGffeDkxbEt9SHHHM3J+z5MZOdZZcSKjc1Vx/hQpNPezwP169adVksddhkZb6YsGLRjCujyKkptJaVw08sJHB0iRoOZk2LGHooLv7pXYcjq9w437/FvCKniFuyVeZCsPYibl89IDJpKbvgMITPKpYHlCIsnYTEPbt02CVFke+NcFf8DPQ9J708i2nKC3TcPFvxjyRCiI51eLjy0As7j0XPODC7LvOzbC9UO1RbHwGwwFdyioemT7K9jf70QBfaYJ9UjjORTGO6HEYOyzbNsL5o/Db4orZ8AIfBDTqZC8O0RNzwQ/coJQhsOpmh41b2ENAB5hqtHjJv/I6fGcezHMOYID3+sYRVhQVnKIfiSupKkSjhM4T1uEMDCVzcs8mt1jcDeFnbFMRkV1mhuRoAt0ZTgm0hmZbV2OiNCSvoNz3klVB2V9DvsLKvMsFnNzBmGjWRUhYqDw41ejUy7Dj3piijn0fHJ8/STi0roj9ShH5BBgMr/5aqz9HK1x12/lOyYDagK0xW3YjBA+8FE1rLp7B70uMKQqw8GmCX4/GecphizPgx3goMkF7Hua4Y3mtaSYQjx8u/cHMZLzGo2B563t+6e5wD+ilkOztZSxIpsJ1sZ5th5gd5tRlvwMAc/IufT+0zoPJcKPzsM7SxkHBqReFx0jonMpamfq8OcpoEmkPHCrTHQD9xYGoYQcUPMOtd70DqXiYjF2nHVKxKtRxKjX1KKUZTNVWheeMo+f6pBWqAs4F7P1MwcOntewENlGU9lp4WCTPZpzTlejVzDkrhphlZtFdOFTbi5Qd/znoJz9FH+FWJmj5IFrGfWoL5gy5gu5H3u4Tym1eyJphnwHQrEOdrb/Q905UtLefCE0eSyGjA+UtCFQgxX5wmOZ1J23iOarNeoqu4OrJR9q9+rUxV3HkrD2irCAiMe4b4f7kcHVgCOPOU4/ob9uqoSmlsNaYM6bthTyp2SsXKtdGsWnEIs+LWmNdbi8r623sr3EKnC5u6+j8rjUvV45YessKnUgEU5OReiJ8hExakmKDjDaScsJnLi5sBGeRlW9lvXlfiDmiS07zAWdgF4bnIpleUPXddhZD0XmpucoOcC8+6rTmmz2sCyum6GXKLACkkahFLQnfCd90n8ZxuRr7KDo2xahwSDDsyJoPYGvz6aJFwAlqYftTVnMp8O8OrjzGDinFE6c95U/J7t2uBXerciHTSpJPrWmtvvTcdpojpuy2NUQWuqbI/HqHP4Y8Q9mMgocIopNBtm82CYz7fv4ctGgTVRY9bNZV6htPdKKSKZplFxO44okOeLhjf3dDtUvEfZTw7ooc4iWixIg3UsIm9m4bVbVS+/6kZA2Gm0qoP+0RuQpNoQ631rYY69WeHM2/hiFOxFCZQt77FSSK7NyBrYlV8alsIfaHC6apdcboTVmDCMqMXFTzySxuRw74KNdAnJpXlPO6jCXgM7pWmZEk4BXVEQmntjs8u/k4J/FhkZ14JdXFqE09R/yz/KpP9SPEwfgtPipQCrf/hIRqYjCc09WUtrkoTpWiCxM2+81vDV9wCZpwsOJ17',
  },
  email: {
    plaintext: 'nimish@example.com',
    sealed:
      'ph:xw1:+nGG4xPv+lLj5e1bvaG1hn3hDxUBvcHbbWtTEZaLozF6P8vl41m01mV9JBaZKNXhaodRKiqGao4F1ht0c7cCY3fQQptHrxJ/22N5qL0da/hmZHlTKXlfkjSvtJa+Es2wcQG98XxpHj4EgmyVXVa2lKrEvLY32CaSyG04fnwcWBoxMwUqr8U5pKFCaC6wEDupqsmfCkKNHhxAg3kjUMAz35NmM8nwNE8ni8WMiW7/imf23m8itr3pcupFFCwbEUPeK+DjkEgyWuRPOzPE35+DMrwY4f6WPjQtkymO7qrFpOivocmElb+I4/P2l4Z+Ov/KNKvV9MdfkupB+32vpFLw4G0tVbTWXPfmSG20OoviEqJmx4aAf4CRsEZX7gEliOYLkNItLQ0Vwi6xZgTvNsHLMiwcodHQOYVGPTVfJ69nMS+p3cNmwah/+4dRrMJ7J0GxtC1ZmiZOEixEvju/KOy++VgTuByMbUbUVoE2YeGqGFILWkD1hO4O8xqdaD2YrTsqAvkoXfU2a5QEmHCiHhbOKZQrjVwnBJmlMKuL0X5BKJ18BiJyP9X16R2PQrKBN6Y9K8wO3+4Q2v1XbCb34E608LVhiay9hMGUcuGfVzmwMYLJAJmX4m3DoFy5RENrwm0ERCFJ/mA7mlspm8FSlZ/vdSTjMKPOZeF4qeJpmwSpJEW2Z9+3ekBivlEFMrecASjhnzyDTmKvw2kf7B3SohHj9c0srnPKHKyu5xYRiXBLSCvJXy8u8ABl3PwRPGE0Rnee3mKYkhVeJ3FsFE+KHSCUmxWS50BHTfkY+kP3wvIZTpDbXQw6XmLnncl4TfCjQCIEQB2Fgc11ofl/+hewZdhEoGrB6YXo4FgDSziMoMPmC4jKO4ey52ngAEC08VrjSI8+B3LQyf2nDbTtaI1kXUNzcrr91K0ZQoNd41m9oMmgsGTyX5DKUm8sz8udDHnn7EYYNspf33P5eLMu5DumbqZ0ujfnQZ+CUWXjTdZ2MfoYvIrZjHdpvr2PRv1hSmrH34TRiOR6CtES3P+f6j0ZxF0gLgVKJn3IkiBqomCtTEB0pAwXtwgr5PH6p5BCFwNee0fQJE6VY7SlxK3Zqp4HKZtSj/Zv8VmJYP3DkLDjZk/XRpAxQ0Y18/UFXQKlR61KMoLpzI4yBB6Ky2k7lAGqzdgfqJ+6J/kERU40OpFQ4Qm7GYGpYe0uL4pnyeDYl/7R7X094+JWBKIf1Jo6KsiIwbVt6zEbAgv0mTrL7aVjFSd6k08sfBXUHs+/r/uo1+9lA8FsnNRYVyhTHNFp/YRi+mfJL6fdubpaExvl5H6EB8ewjaMSi7EB/dWFLmBm8ariNPOmlOu6VFoWODYMMzlMGyYSzez1QsL+tM+g/H7daRZ0uCgCQ8JI834BKVxqAaEs/3qeXE0sQXceTgFUK6JLLkHqMhDLn9rjixCqu3q1JdRW+VquH0/lZDhkpaHB7yNDqSFMdd4/fAdC2EPBNaL4OOMlIrE1cdaO/8aeuDSQ6gUmSGww6xde2AowggHmPQUQnlJMV/w6GANcqqQlK1xmDNTAWTbpvtcBBlybUqE=',
  },
}
