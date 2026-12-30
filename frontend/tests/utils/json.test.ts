import { splitJson } from '@/utils/json'

describe('splitJson', () => {
  test('takes the JSON out of a sentence, in order', () => {
    expect(
      splitJson('Error syncing secrets: {"errors": [{"code": 7003, "message": "No {route} ]"}]}.')
    ).toEqual([
      { text: 'Error syncing secrets:' },
      { json: { errors: [{ code: 7003, message: 'No {route} ]' }] } },
    ])
    expect(splitJson('One: [{"a": "\\"}"}]\nTwo: {"b": {"c": null}} then more')).toEqual([
      { text: 'One:' },
      { json: [{ a: '"}' }] },
      { text: 'Two:' },
      { json: { b: { c: null } } },
      { text: 'then more' },
    ])
  })

  test('takes text that is all JSON', () => {
    expect(splitJson('{"message": "Not Found"}')).toEqual([{ json: { message: 'Not Found' } }])
  })

  test.each([
    ['has none', 'Secrets synced successfully'],
    ['has brackets that are only text', 'HTTP [403] from /projects/{id} [a-zA-Z] {}'],
    ["is written as Python's", "Error: [{'message': 'Not Authorized', 'path': None}]"],
    ['was cut short', 'Error: {"error": {"code": 400}, "details": [{"reason": "inva'],
    ['has JSON within something that is not', `Request failed: {'error': {"code": 1}}`],
    ['has a number too large to keep its digits', 'Error: {"id": 12345678901234567890}'],
  ])('leaves text as it was when it %s', (_, text) => {
    expect(splitJson(text)).toEqual([{ text }])
  })

  test('takes JSON whose large numbers are safe, or are text', () => {
    expect(splitJson('Error: {"id": 9007199254740991, "ref": "12345678901234567890"}')).toEqual([
      { text: 'Error:' },
      { json: { id: 9007199254740991, ref: '12345678901234567890' } },
    ])
  })

  test('takes the JSON that follows some left as written', () => {
    expect(splitJson(`{'a': {"x": 1}} then {"b": 2}`)).toEqual([
      { text: `{'a': {"x": 1}} then` },
      { json: { b: 2 } },
    ])
  })

  test('goes past what only looks like JSON', () => {
    expect(splitJson('{"a": undefined} {"b": 1}')).toEqual([
      { text: '{"a": undefined}' },
      { json: { b: 1 } },
    ])
  })
})
