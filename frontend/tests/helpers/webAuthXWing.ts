import _sodium from 'libsodium-wrappers-sumo'
import {
  WEBAUTH_SEAL_PREFIX,
  WebAuthSealedField,
  webAuthSealContext,
  webAuthSealHost,
} from '@/utils/webAuthV2'

/**
 * The vector the Console, the backend and the CLI all test against: the key pair in libsodium's
 * own X-Wing test (seed 00 01 02 ... 1f), with the link key and the code for it in the request
 * VECTOR_SESSION_ID.
 */
export const VECTOR_LINK_KEY = '3153bedde9d5e8406a7874c46d5f58f1706fcf133b8975b20c35319dfd540157'
export const VECTOR_VERIFICATION_CODE = 'CC9E-259D'

export const VECTOR_SESSION_ID = 'Zk3vN0qXh2s8Jc4LwP1tQg'
/** The Console the CLI sealed SEALED_BY_THE_CLI for. */
export const VECTOR_HOST = 'console.example.com'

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
  field: WebAuthSealedField,
  host: string = webAuthSealHost()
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
  const key = sodium.crypto_generichash(
    32,
    webAuthSealContext(host, sessionId, field),
    sharedSecret
  )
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
 * Values the CLI's own Go code sealed to the vector key, for the request VECTOR_SESSION_ID on
 * the Console VECTOR_HOST.
 * libsodium opening them shows the two sides agree on X-Wing and on the sealing around it.
 */
export const SEALED_BY_THE_CLI = {
  pss: {
    plaintext:
      'pss_user:v1:1111111111111111111111111111111111111111111111111111111111111111:made-by-the-cli-side',
    sealed:
      'ph:xw1:nY8qi2bhcDsDxhPEUdiJiS/ZC6gBjpmZ7p98ip9K8j34PCzGoSA9TNr6XixrxGGszPENu6e9i2nXZo/zfO9LZzo7kwngtsI2EkvETQrDKF/NtcUAbJlbGYy+e6lNzX2dOqaHiENjo1Vh0hgD/iwESG45LnHL5rJettuD4R/QjTTXnVr7Ir/iPPFhVsh6wWj6udLtE/bFjkZidll+hMHDQ9KMMu/pobS6YjTmpzUlSmWDLRfc219s+QIVsAWf7lU9DDw2023pNoddJ3IqVKvAiuQQdtRwMmSIQGmH9GNTlUCUkQ4I+Kc+vix+CPuKxQKjuYoPtJzxJLmiwjWV8TFB6En6nhGn4x4o6iaubPcwXqR2XHn0EXLiGNMvKlL/Bj8/Pn2wga2kYsPc9vOpmuYjz8JH7tTxt2pj4ad+Skx6TlxEb7AYzJn3OaTiXwmZTINaPLcoaQpNRCTu+wt6ogQv/8++uz8FpPAnAyVhOupQIf3RuJPmsWLLF/JAQPwFsU9TSEVHh1Qv9b1RpgIwFn5ujljboycaAVIhz6DijqL6ZjdnEna41jkzZUnj+KmNMBFIDagItRdHszH8kh3UVBlLh+XS1s47RlLiMoG4UFQy6flTXhNq/nrw0HP4fN5n0/H7KjIKXYuL5RgslSRCn6eZk4yqX/e6qCw4yQcaCNoR+l78uCr23weGQbeXR6hly+r/Nyr4csqKHdJ3xs/ljqUdCd6A9qO9OpMlGWeLZGu5t3fqPPO4Xg+xT0jMVuxU/Eef2BT0Zru22BNH4l29brH7OKq5Sm1sPKEtUm+LRdVzQKF4c81LeqEK1QLd3syLE5QjfSKnAOziDLb2qv7WXAbQtnf++wiD4I87q55zZ4OTjXMNQXV2h43bpILaMHy375OLEomW6HPCBExeeCVadmgfWtanTgabpgyr5QRFWxfRe/Pvrhn8WXabKxzuKq+/PGwq+ntW21iLtHjNQCdvZ0UygK5hQDiRdRyT4iNWfDZNr476g0cIYXhe7gIrW4j5K5QQ6htJH/Z7NI0OasHXqXYC5sxnHLcIlotDfgAflj+RTxuyst3PC8wSQ1Y9wKfJm4CbVAL9tJt4TFo4pyUo11IYN5Qgq5LPuY4FYlzODP3ucyYVbB4rijhze8TE35p2oEYELcuz2VUo5SA60p6QX8+OCPxJNwOoEacNgD1HE7yJ26HIMOgqFFLsRFPb/jCLr+XJNBLeGBBsVfsILlTvqB6Y/cfKx6NpixyiKdE6xwL9PBPy8xgdmfnYVUy6D6t/WnGVrXEMlzr+N+0iY9D3gXdAxG4MyDSyPOvMzuTUGQ7EwHA4PGkjAEvU0IaPKUrLzFYNsgLF9xmXNUgitvohrhrslm4znRnfqP0/KLKtismoH+5qJ+TJdVRGk1NiYaVVNXQr7QlLXYbusEY3mrxAu/4AB/hmiIyxHbIL0eIofglO95nvJJKQXHbiFdZHqQ81blT4qbHy1uXchbU/sbTPMH+BCbS6JcM5z3hqvakYiZSCO5lyIWOUShrNBCI2j7nDTnNqudtftLRnYmbvVs+5KkeNkwbBr73pYtziUsO2k5vWThgRQCn1DPKy/s9lOoHnYtYj5bEIK8d2n5OQ5a55wB7e8VkIclZgv1ZNAto8ZhdNRmNs8Zz4LhodGILZrIt0N4SsgZkPQch7tRyb',
  },
  email: {
    plaintext: 'nimish@example.com',
    sealed:
      'ph:xw1:fOH0YipAKAX0x8hrwVdKDqHoGQsg0kjvebbTa5Q2Edd2N5GvkK2Iae3BhFqYxmvxOtv16wekGT2HVyRjsnkxHCqdKb3KDuAOY+DJTOtgXQoqLWp7iXQSBa6DtrWatZKAnA/IJbgYG1HDaN8WiDUf+MQw/bdUKSPAu+7cZ1R0UprI2Ahk+W14qwohbbhOnMyL+YLzS9XbCRvucWzxluw8ikRb+Nqn73rBvQCBEftWCpiJUGw3gh4qgw1QhQUJFJYgyVUPF/vyinKINEYlXI7OK9/TTR15cfIxmWBvsDkwOJ+0Y7gy+lbDog9+Ki5mNrGWPwMWoxrlrv5y++9XYm2jPKzhUQweV5Zy9lDSLtSzNKI4Rd2bKt69Ms5r6oKkGlzZcSARmM7MXkk2Axt/C8Q45o5beg86JGG9QBd/0knQtS7wUM8cpQgJlASsh8tC5NWKdU2cbHiprHzPAk0oDCxAxTWF4WTcvYawIuibEoRt8zq46cZPvXlqbrDiediw/m81d5Bj1HOHxeRTzV1vcsAw7r1wKYAYZ7dLw6+hvJzKCHgtmmPRhy+BfNmiCxCqauS2Bdtyk/bftlgxnB0xMmtlknjs9AHkzIam1gQ3W187iX2biAhVf6Xx+UhvEsOs7DtvV/MvMwYWnpgHwnqKc/pWs1kCQyMAYpzcRx2Frj8RtzidUtJa9h8mgb7qBhyB05PMGYttpt4/1+YkqAMZpK0kN62NBUo4kP0M8+AIJxkQ6EDDWO4zn0PiIoh9Q59yp5NjezMznvRQpqU9XCz4jQaO4a/xrl4xKjum8C0l4n2cIWconmvKTUADdewrgGXWFhNXb5UkDNs/mMZLNl7VeZD4Z59+cjqImve6SZxyktjMN/WER2OWTlSbasTmx14ffkYVxnEv/hfYxwr6fk8g44Pt61xJbydR88U9KYfNqK2GqLXGSJIPFolxa2mpi90+YUSMrJg+fbukTtkgzG/OFtYKPwtvoZm+1UpBM3v3qojGpJgy96/T04RJMAtwqP+l8cPCpFBZli4otsVPMIm+U1QmQYXgU2i38gXJOCfi+pIbaGdXACPVnqZBzRaHUfKKz72SKJ3HVDj9swJ26ntXHDtI92gHH9K/TQUoGCwAdX8V2qOgAmvstL0US49/3svLxCXIM4L0goirqTziOdInFYO/El9CvMlIdy3AWzNh+EE1MB8NDsZAs+dTYzHrUvuz2HZg1mC/9mqSHEAafpH2nYKrMzmfXdW4LLXMqW6a5AkkI1JJfd2cAu7lNXvf7GLtJDhq07vFJK6+pKXq5NgXvVmtPKKYssfizhoC0hIvgzbgIOfPNUGMFRbkBdG1sV0+JQ63jiRnL+ThMvcevGpjs/G0Z2ta72q02zIGjkBQnNNbxT6QBqWo6ATRhNDrWNHau2vgw9zmYQRVupd0/Mwca37xsRgHcf5cVR+/ZqIcRfDqdN7IfjyILCMwZj9ToKIA8zdBc631I6wBWCumc4iKJuYKZx2WIdxUD2Jo6vsKnYoAYwdAweUS3sls0grMKbb/7UXSTslpduBUinqwfQjsxXB02Kvdzylu5lPtRtw=',
  },
}
