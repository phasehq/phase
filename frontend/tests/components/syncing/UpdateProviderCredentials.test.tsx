import { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { ProviderCredentialsType } from '@/apollo/graphql'

const mockSave = jest.fn()
jest.mock(
  '@/graphql/queries/syncing/getServerKey.gql',
  () => ({ __esModule: true, default: 'GetServerKey' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/syncing/updateProviderCreds.gql',
  () => ({ __esModule: true, default: 'UpdateProviderCreds' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/syncing/validateRotationCredentials.gql',
  () => ({ __esModule: true, default: 'ValidateRotationCredentials' }),
  { virtual: true }
)
jest.mock('@apollo/client', () => ({
  useQuery: () => ({ data: { serverPublicKey: 'server-key' } }),
  useMutation: () => [mockSave],
}))
jest.mock('@/contexts/organisationContext', () => {
  const { createContext } = jest.requireActual('react')
  return { organisationContext: createContext({ activeOrganisation: { id: 'org-1' } }) }
})
jest.mock('@/utils/access/permissions', () => ({ userHasPermission: () => true }))
jest.mock('@/utils/syncing/general', () => ({
  isCredentialSecret: () => false,
  encryptProviderCredentials: async (_provider: object, credentials: object) => credentials,
}))
jest.mock('@/components/syncing/ProviderIcon', () => ({ ProviderIcon: () => null }))
jest.mock('@/components/syncing/DeleteProviderCredentialDialog', () => ({
  DeleteProviderCredentialDialog: () => null,
}))
jest.mock('@/components/syncing/GCP/GCPWorkloadIdentityDetails', () => ({
  GCPWorkloadIdentityDetails: () => null,
}))
jest.mock('@/components/syncing/AWS/AWSExternalIdDetails', () => ({
  AWSExternalIdDetails: () => null,
}))
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { UpdateProviderCredentials } from '@/components/syncing/UpdateProviderCredentials'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const AWS = { id: 'aws', expectedCredentials: ['access_key_id', 'secret_access_key', 'region'] }
const NOMAD = { id: 'hashicorp_nomad', expectedCredentials: ['nomad_addr', 'nomad_token_secret'] }
const GCP = { id: 'gcp', expectedCredentials: ['workload_identity_provider', 'private_key'] }

let container: HTMLElement, root: Root

const open = async (provider: object, values: object | null) => {
  const credential = {
    id: 'cred-1',
    name: 'Production',
    provider: { name: 'Provider', optionalCredentials: [], ...provider },
    credentials: values && JSON.stringify(values),
  } as unknown as ProviderCredentialsType
  await act(async () => root.render(<UpdateProviderCredentials credential={credential} />))
}

const fill = async (label: string, value: string) => {
  const field = Array.from(container.querySelectorAll('label')).find((el) =>
    el.textContent?.startsWith(label)
  )!
  const input = field.parentElement!.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const saveButton = () =>
  Array.from(container.querySelectorAll('button')).find((el) => el.textContent?.includes('Save'))!

const save = async () => {
  expect(saveButton().disabled).toBe(false)
  await act(async () => saveButton().click())
  const { name, credentials } = mockSave.mock.calls[0][0].variables
  return { name, credentials: JSON.parse(credentials) }
}

beforeEach(() => {
  mockSave.mockReset()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

describe('a credential whose stored values are not shown', () => {
  it('needs all of them again, because saving replaces them', async () => {
    await open(AWS, null)
    await fill('Name', 'Staging')

    expect(container.textContent).toContain('Enter them again')
    expect(saveButton().disabled).toBe(true)

    await fill('ACCESS KEY ID', 'AKIA')
    expect(saveButton().disabled).toBe(true)

    await fill('SECRET ACCESS KEY', 'secret')
    expect(container.textContent).not.toContain('Enter them again')
    expect(await save()).toEqual({
      name: 'Staging',
      credentials: {
        access_key_id: 'AKIA',
        secret_access_key: 'secret',
        region: 'us-east-1', // The one that the picker shows
      },
    })
  })

  it('leaves Google Cloud to the server, as there is nothing to enter here', async () => {
    await open(GCP, null)
    await fill('Name', 'Staging')

    expect(container.textContent).not.toContain('Enter them again')
    expect(await save()).toEqual({ name: 'Staging', credentials: {} })
  })
})

it('renames a credential whose values are shown, also with a blank one', async () => {
  await open(NOMAD, { nomad_addr: 'https://nomad.test', nomad_token_secret: '' })
  await fill('Name', 'Staging')

  expect(container.textContent).not.toContain('Enter them again')
  expect(await save()).toEqual({
    name: 'Staging',
    credentials: { nomad_addr: 'https://nomad.test', nomad_token_secret: '' },
  })
})
