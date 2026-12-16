import { withoutCliLoginLink } from '@/utils/posthog'

const ID = 'Zk3vN0qXh2s8Jc4LwP1tQg'
const KEY = '9b2e4c61f0a87d35e2c94b1076af3d58c41e7b920d6fa3158e04c7b2916d5fa0'

describe('withoutCliLoginLink', () => {
  test.each([
    [
      'the approval page',
      `https://console.example.com/webauth/v2/${ID}/${KEY}`,
      'https://console.example.com/webauth/v2',
    ],
    ['its path alone', `/webauth/v2/${ID}/${KEY}`, '/webauth/v2'],
    [
      'sign-in on the way to it',
      `https://console.example.com/login?callbackUrl=%2Fwebauth%2Fv2%2F${ID}%2F${KEY}&email=a%40b.c`,
      'https://console.example.com/login?callbackUrl=%2Fwebauth%2Fv2&email=a%40b.c',
    ],
    [
      'a callbackUrl that was encoded twice',
      `/signup?next=%2Flogin%3FcallbackUrl%3D%252Fwebauth%252Fv2%252F${ID}%252F${KEY}`,
      '/signup?next=%2Flogin%3FcallbackUrl%3D%252Fwebauth%252Fv2',
    ],
  ])('%s keeps the page and drops the request', (_name, address, kept) => {
    expect(withoutCliLoginLink(address)).toBe(kept)
    expect(withoutCliLoginLink(address)).not.toContain(ID)
    expect(withoutCliLoginLink(address)).not.toContain(KEY)
  })

  test.each([
    'https://console.example.com/acme/apps/5f0c/environments',
    'https://console.example.com/webauth/v2',
    'https://console.example.com/login?callbackUrl=%2Facme%2Fapps',
    // The older login's link carries no open request
    'https://console.example.com/webauth/ODAwMi1hYmMtbmFtZQ==',
  ])('%s is left as it is', (address) => {
    expect(withoutCliLoginLink(address)).toBe(address)
  })
})
