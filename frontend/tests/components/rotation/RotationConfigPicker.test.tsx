import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

const mockUseQuery = jest.fn()
jest.mock('@apollo/client', () => ({ useQuery: (...args: unknown[]) => mockUseQuery(...args) }))
jest.mock(
  '@/graphql/queries/secrets/rotation/getRotationProviderResources.gql',
  () => ({ GetRotationProviderResources: { kind: 'Document' } }),
  { virtual: true }
)

import {
  RotationChoicePicker,
  RotationResourcePicker,
} from '@/ee/components/secrets/rotation/RotationConfigPicker'
import { RotationConfigField } from '@/utils/rotation'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const projectField: RotationConfigField = {
  id: 'project_id',
  label: 'Project',
  required: true,
  resource_type: 'project',
  depends_on: ['region'],
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  mockUseQuery.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const renderPicker = (props: Partial<React.ComponentProps<typeof RotationResourcePicker>> = {}) => {
  const onChange = jest.fn()
  act(() => {
    root.render(
      <RotationResourcePicker
        providerId="openai"
        environmentId="env-1"
        credentialId="cred-1"
        field={projectField}
        value=""
        onChange={onChange}
        config={{ region: 'us', name_template: 'phase-{id}' }}
        {...props}
      />
    )
  })
  return onChange
}

it('asks for service credentials before loading options', () => {
  mockUseQuery.mockReturnValue({ data: undefined, loading: false, error: undefined })

  renderPicker({ credentialId: null })

  expect(container.textContent).toContain('Pick service credentials in the previous step')
  expect(mockUseQuery.mock.calls[0][1].skip).toBe(true)
})

it('queries the field resource type with only its dependencies', () => {
  mockUseQuery.mockReturnValue({ data: undefined, loading: true, error: undefined })

  renderPicker()

  const { variables, skip } = mockUseQuery.mock.calls[0][1]
  expect(skip).toBe(false)
  expect(variables).toEqual({
    providerId: 'openai',
    authenticationId: 'cred-1',
    environmentId: 'env-1',
    resourceType: 'project',
    config: { region: 'us' },
  })
  expect(container.textContent).toContain('Loading…')
})

it('needs a choice when required, then shows its name and id', () => {
  mockUseQuery.mockReturnValue({
    data: {
      rotationProviderResources: [
        { id: 'proj_a', name: 'Live', description: '' },
        { id: 'proj_b', name: 'Other', description: '' },
      ],
    },
    loading: false,
    error: undefined,
  })

  renderPicker()
  const formField = container.querySelector('input')!
  expect(formField.checkValidity()).toBe(false)

  renderPicker({ value: 'proj_b' })
  expect(formField.checkValidity()).toBe(true)
  expect(container.querySelector('button')!.textContent).toBe('Otherproj_b')
})

it('summarises multi-select values and keeps unknown ids', () => {
  mockUseQuery.mockReturnValue({
    data: { rotationProviderResources: [{ id: 'p1', name: 'Readers', description: '' }] },
    loading: false,
    error: undefined,
  })

  renderPicker({
    field: { ...projectField, field_type: 'list', depends_on: [] },
    value: ['p1', 'p2'],
  })

  expect(container.textContent).toContain('Readers, p2')
})

it('falls back to manual entry when options fail to load', () => {
  mockUseQuery.mockReturnValue({
    data: undefined,
    loading: false,
    error: new Error('Provider authentication failed'),
  })

  const onChange = renderPicker()

  expect(container.textContent).toContain('Provider authentication failed')
  const input = container.querySelector('input') as HTMLInputElement
  expect(input).not.toBeNull()

  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setValue.call(input, 'proj_manual')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(onChange).toHaveBeenCalledWith('proj_manual')
})

it('renders static choices without querying the provider', () => {
  act(() => {
    root.render(
      <RotationChoicePicker
        field={{ id: 'access_level', label: 'Access level', choices: ['guest', 'developer'] }}
        value="developer"
        onChange={jest.fn()}
      />
    )
  })

  expect(container.textContent).toContain('developer')
  expect(mockUseQuery).not.toHaveBeenCalled()
})

it('clears the value when a dependency changes, but not on first render', () => {
  jest.useFakeTimers()
  try {
    mockUseQuery.mockReturnValue({ data: undefined, loading: false, error: undefined })
    const onChange = renderPicker({ value: 'proj_b', config: { region: 'us' } })
    act(() => jest.advanceTimersByTime(500))
    expect(onChange).not.toHaveBeenCalled()

    act(() => {
      root.render(
        <RotationResourcePicker
          providerId="openai"
          environmentId="env-1"
          credentialId="cred-1"
          field={projectField}
          value="proj_b"
          onChange={onChange}
          config={{ region: 'eu' }}
        />
      )
    })
    act(() => jest.advanceTimersByTime(500))
    expect(onChange).toHaveBeenCalledWith('')
  } finally {
    jest.useRealTimers()
  }
})

describe('searching a list that can also make a new user', () => {
  const userField: RotationConfigField = {
    id: 'user_mode',
    label: 'IAM user',
    required: true,
    resource_type: 'iam_user',
    choices: ['existing', 'create'],
    choice_labels: { create: 'New IAM user' },
    picks: { field: 'user_name', value: 'existing', new_fields: ['new_user_name'] },
  }
  const onPick = jest.fn()
  const searchField = () => container.querySelector<HTMLInputElement>('[role="combobox"]')

  const search = async (text: string, result = {}) => {
    mockUseQuery.mockReturnValue({
      data: {
        rotationProviderResources: ['my-app', 'app', 'mailer'].map((name) => ({
          id: name,
          name,
          description: '/',
        })),
      },
      loading: false,
      error: undefined,
      ...result,
    })
    renderPicker({ field: userField, value: 'existing', config: {}, onPick })
    await act(async () => container.querySelector('button')!.click())
    const input = searchField()!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    return () =>
      act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
  }

  beforeEach(() => {
    onPick.mockReset()
    Element.prototype.scrollIntoView = jest.fn()
  })

  it('picks the best match on Enter', async () => {
    const enter = await search('App')

    expect(container.textContent).toContain('my-app')
    expect(container.textContent).not.toContain('mailer')
    expect(container.textContent).not.toContain('New IAM user')

    await enter()
    expect(onPick).toHaveBeenCalledWith({ user_mode: 'existing', user_name: 'app' })
  })

  it('takes a typed ID in the same field when the list fails to load', async () => {
    const refetch = jest.fn().mockResolvedValue({})
    const enter = await search('billing', {
      data: undefined,
      error: new Error('AWS is busy.'),
      refetch,
    })

    expect(container.textContent).toContain("Couldn't load the list. AWS is busy.")
    expect(container.textContent).toContain('New IAM user “billing”')
    expect(searchField()).not.toBeNull()

    await enter()
    expect(onPick).toHaveBeenCalledWith({ user_mode: 'existing', user_name: 'billing' })
    expect(searchField()).toBeNull()

    const retry = Array.from(container.querySelectorAll('button')).at(-1)!
    await act(async () => retry.click())
    expect(retry.textContent).toBe('Try again')
    expect(refetch).toHaveBeenCalled()
  })

  it('makes a new user out of a name that nothing matches', async () => {
    const enter = await search('billing')

    expect(container.textContent).toContain('New IAM user “billing”')
    expect(container.textContent).toContain('No results for “billing”')

    await enter()
    expect(onPick).toHaveBeenCalledWith({
      user_mode: 'create',
      user_name: '',
      new_user_name: 'billing',
    })
  })
})
