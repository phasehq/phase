import {
  ApiRotatingSecretCredentialStatusChoices as Status,
  RotatingSecretCredentialType,
} from '@/apollo/graphql'
import {
  applyingChange,
  coerceConfigForSubmit,
  configFieldDisplayValue,
  findInvalidJsonField,
  findMissingRequiredField,
  isConfigValueMissing,
  pickedFieldIds,
  RotationConfigField,
} from '@/utils/rotation'

const fields: RotationConfigField[] = [
  { id: 'models', label: 'Models', field_type: 'list', required: false },
  { id: 'max_budget', label: 'Max budget', field_type: 'int', required: false },
  { id: 'policies', label: 'Policies', field_type: 'json', required: false },
  { id: 'blocked', label: 'Blocked', field_type: 'bool', required: false },
  { id: 'project_id', label: 'Project', required: true, resource_type: 'project' },
]

describe('coerceConfigForSubmit', () => {
  test('splits list fields on commas and drops blanks', () => {
    expect(coerceConfigForSubmit({ models: ' gpt-4o, ,o3 ,' }, fields)).toEqual({
      models: ['gpt-4o', 'o3'],
    })
    expect(coerceConfigForSubmit({ models: '  ' }, fields)).toEqual({ models: [] })
  })

  test('parses numeric fields and omits empty ones', () => {
    expect(coerceConfigForSubmit({ max_budget: '12.5' }, fields)).toEqual({ max_budget: 12.5 })
    expect(coerceConfigForSubmit({ max_budget: ' ' }, fields)).toEqual({})
    expect(coerceConfigForSubmit({ max_budget: 'ten' }, fields)).toEqual({ max_budget: 'ten' })
  })

  test('parses json fields and keeps invalid input for the server to reject', () => {
    expect(coerceConfigForSubmit({ policies: '[{"effect": "allow"}]' }, fields)).toEqual({
      policies: [{ effect: 'allow' }],
    })
    expect(coerceConfigForSubmit({ policies: '' }, fields)).toEqual({})
    expect(coerceConfigForSubmit({ policies: '{nope' }, fields)).toEqual({ policies: '{nope' })
  })

  test('passes through typed values, strings and keys outside the schema', () => {
    const input = {
      models: ['a'],
      blocked: true,
      project_id: 'proj_1',
      metadata: { team: 'core' },
      name_template: 'phase-{id}',
    }
    expect(coerceConfigForSubmit(input, fields)).toEqual(input)
  })
})

describe('required and json validation', () => {
  test('treats blank strings and empty lists as missing', () => {
    expect(isConfigValueMissing(undefined)).toBe(true)
    expect(isConfigValueMissing(null)).toBe(true)
    expect(isConfigValueMissing('  ')).toBe(true)
    expect(isConfigValueMissing([])).toBe(true)
    expect(isConfigValueMissing(0)).toBe(false)
    expect(isConfigValueMissing(false)).toBe(false)
    expect(isConfigValueMissing(['a'])).toBe(false)
  })

  test('finds the first missing required field', () => {
    expect(findMissingRequiredField({}, fields)?.id).toBe('project_id')
    expect(findMissingRequiredField({ project_id: 'proj_1' }, fields)).toBeUndefined()
  })

  test('flags json fields that do not parse', () => {
    expect(findInvalidJsonField({ policies: '{nope' }, fields)?.id).toBe('policies')
    expect(findInvalidJsonField({ policies: '{"a": 1}' }, fields)).toBeUndefined()
    expect(findInvalidJsonField({ policies: { a: 1 } }, fields)).toBeUndefined()
  })
})

describe('fields shown for one mode only', () => {
  const modeFields: RotationConfigField[] = [
    { id: 'user_mode', label: 'IAM user', required: true, choices: ['existing', 'create'] },
    {
      id: 'user_name',
      label: 'Existing IAM user',
      required: true,
      visible_when: { user_mode: ['existing'] },
    },
    {
      id: 'new_user_name',
      label: 'New user name',
      required: true,
      visible_when: { user_mode: ['create'] },
    },
    {
      id: 'policy_arns',
      label: 'Policies',
      field_type: 'list',
      visible_when: { user_mode: ['create'] },
    },
    {
      id: 'inline_policy',
      label: 'Inline policy',
      field_type: 'json',
      visible_when: { user_mode: ['create'] },
    },
  ]

  test('only the chosen mode requires its fields', () => {
    expect(findMissingRequiredField({ user_mode: 'existing' }, modeFields)?.id).toBe('user_name')
    expect(findMissingRequiredField({ user_mode: 'create' }, modeFields)?.id).toBe('new_user_name')
  })

  test('a hidden json field does not block the step', () => {
    const typed = { inline_policy: '{nope' }
    expect(findInvalidJsonField({ ...typed, user_mode: 'existing' }, modeFields)).toBeUndefined()
    expect(findInvalidJsonField({ ...typed, user_mode: 'create' }, modeFields)?.id).toBe(
      'inline_policy'
    )
  })

  test('only a field that names a picked field picks one', () => {
    const fields: RotationConfigField[] = [
      { id: 'user_mode', label: 'User', picks: { field: 'user_id', value: 'existing' } },
      { id: 'user_group_id', label: 'Group', picks: {} as RotationConfigField['picks'] },
    ]
    expect([...pickedFieldIds(fields)]).toEqual(['user_id'])
  })

  test('values typed for the other mode are not submitted', () => {
    expect(
      coerceConfigForSubmit(
        { user_mode: 'existing', user_name: 'ci', new_user_name: 'x', policy_arns: 'a, b' },
        modeFields
      )
    ).toEqual({ user_mode: 'existing', user_name: 'ci' })
  })
})

describe('configFieldDisplayValue', () => {
  test('renders lists, json and scalars for text inputs', () => {
    expect(configFieldDisplayValue(fields[0], ['a', 'b'])).toBe('a, b')
    expect(configFieldDisplayValue(fields[2], { a: 1 })).toBe('{\n  "a": 1\n}')
    expect(configFieldDisplayValue(fields[2], '{"a": 1}')).toBe('{"a": 1}')
    expect(configFieldDisplayValue(fields[1], 5)).toBe('5')
    expect(configFieldDisplayValue(fields[1], undefined)).toBe('')
  })
})

test('tells what a slow provider is still applying', () => {
  const change = (...credentials: Partial<RotatingSecretCredentialType>[]) =>
    applyingChange({ credentials: credentials as RotatingSecretCredentialType[] })
  const accepted = '2026-12-21T11:18:00Z'

  expect(change({ status: Status.Active }, { status: Status.Expiring })).toBeNull()
  expect(change({ status: Status.Active }, { status: Status.Pending })).toBe('adding')
  expect(change({ status: Status.Revoking, revokedAt: accepted })).toBe('removing')
  // A revoke the provider hasn't taken yet
  expect(change({ status: Status.Revoking })).toBeNull()
})
