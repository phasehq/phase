import { act, createRef } from 'react'
import { createRoot, Root } from 'react-dom/client'

import { RotatingSecretType } from '@/apollo/graphql'

const mockDelete = jest.fn()
jest.mock('@apollo/client', () => ({
  useQuery: () => ({ data: undefined }),
  useMutation: (operation: string) => [
    operation === 'DeleteRotatingSecretOP' ? mockDelete : jest.fn(),
    { loading: false },
  ],
  useApolloClient: () => ({ refetchQueries: jest.fn() }),
}))
jest.mock(
  '@/graphql/queries/secrets/rotation/getRotatingSecrets.gql',
  () => ({ GetRotatingSecrets: 'GetRotatingSecrets' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/queries/secrets/rotation/getRotationExistingCredentials.gql',
  () => ({ GetRotationExistingCredentials: 'GetRotationExistingCredentials' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/queries/secrets/rotation/getRotationProviders.gql',
  () => ({ GetRotationProviders: 'GetRotationProviders' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/environments/secrets/rotation/deleteRotatingSecret.gql',
  () => ({ DeleteRotatingSecretOP: 'DeleteRotatingSecretOP' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/environments/secrets/rotation/pauseRotatingSecret.gql',
  () => ({ PauseRotatingSecretOP: 'PauseRotatingSecretOP' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/environments/secrets/rotation/resumeRotatingSecret.gql',
  () => ({ ResumeRotatingSecretOP: 'ResumeRotatingSecretOP' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/environments/secrets/rotation/revokeRotatingSecretCredential.gql',
  () => ({ RevokeRotatingSecretCredentialOP: 'RevokeRotatingSecretCredentialOP' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/environments/secrets/rotation/rotateRotatingSecret.gql',
  () => ({ RotateRotatingSecretOP: 'RotateRotatingSecretOP' }),
  { virtual: true }
)
jest.mock(
  '@/graphql/mutations/environments/secrets/rotation/takeOverRotatingSecretCredentials.gql',
  () => ({ TakeOverRotatingSecretCredentialsOP: 'TakeOverRotatingSecretCredentialsOP' }),
  { virtual: true }
)
jest.mock('@/contexts/organisationContext', () => {
  const { createContext } = jest.requireActual('react')
  return { organisationContext: createContext({ activeOrganisation: { id: 'org-1' } }) }
})
jest.mock('@/ee/components/secrets/rotation/EditRotatingSecretDialog', () => ({
  EditRotatingSecretDialog: () => null,
}))
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { ManageRotatingSecretDialog } from '@/ee/components/secrets/rotation/ManageRotatingSecretDialog'
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const rotatingSecret = {
  id: 'rs-1',
  name: 'Mailer',
  provider: 'aws_ses_smtp',
  isActive: true,
  health: 'HEALTHY',
  config: { user_mode: 'create', new_user_name: 'mailer-bot' },
  keyMap: [{ id: 'smtp_username' }, { id: 'smtp_password' }],
  environment: { id: 'env-1', name: 'Production' },
  credentials: [
    {
      id: 'cred-1',
      status: 'ACTIVE',
      providerCredentialId: '123456789012:mailer-bot:AKIA1',
      revokedAt: null,
    },
  ],
  events: [],
} as unknown as RotatingSecretType

const dialogs = () => document.querySelectorAll('[role="dialog"]')
const buttons = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].filter(
    (b) => b.textContent?.trim() === label
  )
const click = (el: HTMLElement) => act(async () => el.click())

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  mockDelete.mockReset().mockResolvedValue({})
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

it('deletes only after the pop-up is accepted, then closes both dialogs', async () => {
  const ref = createRef<{ openModal: () => void; closeModal: () => void }>()
  await act(async () =>
    root.render(<ManageRotatingSecretDialog ref={ref} rotatingSecret={rotatingSecret} />)
  )
  await act(async () => ref.current!.openModal())
  await click(
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Danger zone')
    )!
  )
  await click(buttons('Delete')[0])

  expect(dialogs()).toHaveLength(2)
  const text = document.body.textContent
  expect(text).toContain('Delete its 2 secrets from Production')
  expect(text).toContain('Revoke its live credential at the provider')
  expect(text).toContain('Delete the user mailer-bot, which Phase created')
  const confirm = buttons('Delete').at(-1)!
  expect(confirm.disabled).toBe(true)

  await click(document.querySelector<HTMLElement>('[role="dialog"] [role="checkbox"]')!)
  await click(confirm)

  expect(mockDelete).toHaveBeenCalledWith({ variables: { rotatingSecretId: 'rs-1' } })
  await act(async () => new Promise((resolve) => setTimeout(resolve, 500)))
  expect(dialogs()).toHaveLength(0)
})
