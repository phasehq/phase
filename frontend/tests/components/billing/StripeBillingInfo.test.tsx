import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useMutation, useQuery } from '@apollo/client'
import { StripeBillingInfo } from '@/ee/billing/StripeBillingInfo'
import { organisationContext } from '@/contexts/organisationContext'
import { useBillingIssue } from '@/ee/billing/billingIssue'

jest.mock('@/graphql/mutations/billing/cancelProSubscription.gql', () => ({
  CancelStripeSubscription: Symbol('CancelStripeSubscription'),
}))
jest.mock('@/graphql/mutations/billing/deletePaymentMethod.gql', () => ({
  DeleteStripePaymentMethod: Symbol('DeleteStripePaymentMethod'),
}))
jest.mock('@/graphql/queries/billing/getOrganisationBillingIssue.gql', () => ({
  GetOrganisationBillingIssue: Symbol('GetOrganisationBillingIssue'),
}))
jest.mock('@/graphql/queries/getOrganisations.gql', () => ({
  GetOrganisations: Symbol('GetOrganisations'),
}))
jest.mock('@/graphql/queries/billing/getSubscriptionDetails.gql', () => ({
  GetSubscriptionDetails: Symbol('GetSubscriptionDetails'),
}))
jest.mock('@/graphql/mutations/billing/resumeProSubscription.gql', () => ({
  ResumeStripeSubscription: Symbol('ResumeStripeSubscription'),
}))
jest.mock('@/graphql/mutations/billing/setDefaultPaymentMethod.gql', () => ({
  SetDefaultStripePaymentMethodOp: Symbol('SetDefaultStripePaymentMethodOp'),
}))
jest.mock('@stripe/stripe-js', () => ({ loadStripe: jest.fn(() => Promise.resolve(null)) }))
jest.mock('@stripe/react-stripe-js', () => ({
  Elements: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
jest.mock('@/ee/billing/AddPaymentMethodForm', () => ({
  AddPaymentMethodDialog: () => null,
  AddPaymentMethodForm: () => null,
}))
jest.mock('@/ee/billing/ModifySubscriptionDialog', () => ({
  ModifySubscriptionDialog: () => <button type="button">Modify</button>,
}))
jest.mock('@/ee/billing/StripeCustomerPortalLink', () => ({
  StripeCustomerPortalLink: () => <button type="button">Manage billing</button>,
}))
jest.mock('@/ee/billing/billingIssue', () => ({
  ...jest.requireActual('@/ee/billing/billingIssue'),
  useBillingIssue: jest.fn(),
}))
jest.mock('@/utils/access/permissions', () => ({ userHasPermission: jest.fn(() => true) }))
import { userHasPermission } from '@/utils/access/permissions'
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
  useLazyQuery: jest.fn(() => [jest.fn()]),
  useMutation: jest.fn(),
  useQuery: jest.fn(),
}))
jest.mock('@/contexts/organisationContext', () => ({
  organisationContext: jest
    .requireActual<typeof import('react')>('react')
    .createContext({ activeOrganisation: undefined }),
}))
jest.mock('@/components/common/GenericDialog', () => {
  const ReactModule = jest.requireActual<typeof React>('react')
  return {
    __esModule: true,
    default: ReactModule.forwardRef(function MockGenericDialog(
      { buttonContent }: { buttonContent?: React.ReactNode },
      ref: React.ForwardedRef<{ closeModal: () => void }>
    ) {
      ReactModule.useImperativeHandle(ref, () => ({ closeModal: jest.fn() }))
      return buttonContent ? <button type="button">{buttonContent}</button> : null
    }),
  }
})
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const now = Math.floor(Date.now() / 1000)
const subscription = (overrides = {}) => ({
  data: {
    stripeSubscriptionDetails: {
      subscriptionId: 'sub_1',
      planName: 'Phase Enterprise',
      planType: 'ENTERPRISE',
      billingPeriod: 'MONTHLY',
      status: 'active',
      nextPaymentAmount: 72000,
      currentPeriodStart: now - 86400,
      currentPeriodEnd: now + 86400 * 18,
      renewalDate: now + 86400 * 18,
      cancelAt: null,
      cancelAtPeriodEnd: false,
      paymentMethods: [{ id: 'pm_1', brand: 'visa', last4: '4242', isDefault: true }],
      ...overrides,
    },
  },
  loading: false,
})

describe('StripeBillingInfo', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    ;(useMutation as jest.Mock).mockReturnValue([jest.fn(), { loading: false }])
    ;(useBillingIssue as jest.Mock).mockReturnValue(null)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const render = async (data: object, plan = 'EN') => {
    ;(useQuery as jest.Mock).mockReturnValue(data)
    await act(async () => {
      root.render(
        <organisationContext.Provider
          value={{ activeOrganisation: { id: 'org-1', plan, role: {} } } as never}
        >
          <StripeBillingInfo />
        </organisationContext.Provider>
      )
    })
  }

  const buttons = () =>
    Array.from(container.querySelectorAll('button')).map((button) => button.textContent?.trim())

  test('an active plan shows its status, next payment, and Cancel last', async () => {
    await render(subscription())

    expect(container.textContent).toContain('Phase EnterpriseActive')
    expect(container.textContent).toContain('on card ending in 4242')
    expect(buttons()).toEqual(['Modify', 'Manage billing', 'Cancel'])
  })

  test('a Stripe status is shown in sentence case', async () => {
    await render(subscription({ status: 'past_due' }))

    expect(container.textContent).toContain('Past due')
  })

  test('a cancelled plan says when it ends and offers Resume in place of Cancel', async () => {
    await render(subscription({ cancelAtPeriodEnd: true, cancelAt: now + 86400 * 18 }))

    expect(container.textContent).toContain('Cancelled')
    expect(container.textContent).toContain('Ends in')
    expect(buttons()).toEqual(['Manage billing', 'Resume'])
  })

  test('a payment problem leads with Pay invoice and says what is wrong', async () => {
    ;(useBillingIssue as jest.Mock).mockReturnValue({
      status: 'PAST_DUE',
      invoiceUrl: 'https://invoice.example/1',
    })
    await render(subscription({ status: 'past_due' }))

    expect(container.textContent).toContain('Payment overdue')
    expect(container.textContent).toContain("An invoice for this organisation's subscription")
    expect(buttons()).toEqual(['Pay invoice', 'Modify', 'Manage billing', 'Cancel'])
  })

  test('a role that may update billing but not read it sees nothing, not a spinner', async () => {
    ;(userHasPermission as jest.Mock).mockImplementation(
      (_permissions: unknown, _resource: string, action: string) => action !== 'read'
    )
    await render({ data: undefined, loading: false })

    expect(container.innerHTML).toBe('')
    ;(userHasPermission as jest.Mock).mockImplementation(() => true)
  })

  test('Free shows the plan and Manage billing only', async () => {
    await render(subscription({ planName: 'Phase Free' }), 'FR')

    expect(container.textContent).toContain('Phase Free')
    expect(container.textContent).not.toContain('Billing cycle')
    expect(buttons()).toEqual(['Manage billing'])
  })
})
