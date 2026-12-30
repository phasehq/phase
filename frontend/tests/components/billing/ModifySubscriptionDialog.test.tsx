import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useMutation, useQuery } from '@apollo/client'
import { ModifySubscriptionDialog } from '@/ee/billing/ModifySubscriptionDialog'
import { organisationContext } from '@/contexts/organisationContext'
import { GetSubscriptionDetails } from '@/graphql/queries/billing/getSubscriptionDetails.gql'
import { GetStripeSubscriptionEstimate } from '@/graphql/queries/billing/getSubscriptionPrice.gql'

jest.mock('@/graphql/queries/billing/getSubscriptionDetails.gql', () => ({
  GetSubscriptionDetails: Symbol('GetSubscriptionDetails'),
}))
jest.mock('@/graphql/queries/billing/getSubscriptionPrice.gql', () => ({
  GetStripeSubscriptionEstimate: Symbol('GetStripeSubscriptionEstimate'),
}))
jest.mock('@/graphql/mutations/billing/modifySubscription.gql', () => ({
  ModifyStripeSubscription: Symbol('ModifyStripeSubscription'),
}))
jest.mock('@/graphql/queries/getOrganisations.gql', () => ({
  GetOrganisations: Symbol('GetOrganisations'),
}))
jest.mock('@/utils/access/permissions', () => ({ userHasPermission: () => true }))
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
import { toast } from 'react-toastify'
jest.mock('@apollo/client', () => ({
  ...jest.requireActual('@apollo/client'),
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
      {
        children,
        title,
        onOpen,
      }: { children: React.ReactNode; title: string; onOpen?: () => void },
      ref: React.ForwardedRef<{ closeModal: () => void }>
    ) {
      ReactModule.useImperativeHandle(ref, () => ({ closeModal: jest.fn() }))
      // Rendered open
      ReactModule.useEffect(() => onOpen?.(), [])
      return (
        <div data-testid="dialog">
          <h2>{title}</h2>
          {children}
        </div>
      )
    }),
  }
})
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

// Apollo hands back the same object until the data changes
const SUBSCRIPTION = {
  data: {
    stripeSubscriptionDetails: {
      subscriptionId: 'sub_1',
      planType: 'ENTERPRISE',
      billingPeriod: 'MONTHLY',
    },
  },
  loading: false,
}

const PRICES: Record<string, Record<string, number>> = {
  PRO: { MONTHLY: 18, YEARLY: 180 },
  ENTERPRISE: { MONTHLY: 45, YEARLY: 450 },
}

describe('ModifySubscriptionDialog', () => {
  let container: HTMLDivElement
  let root: Root
  let modify: jest.Mock

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    modify = jest
      .fn()
      .mockResolvedValue({ data: { modifySubscription: { success: true, message: 'ok' } } })
    ;(useMutation as jest.Mock).mockReturnValue([modify, { loading: false }])
    ;(useQuery as jest.Mock).mockImplementation((document, options) => {
      if (document === GetSubscriptionDetails) return SUBSCRIPTION
      if (document === GetStripeSubscriptionEstimate) {
        const { planType, billingPeriod } = options.variables
        if (options.skip || !billingPeriod) return { data: undefined }
        const unitPrice = PRICES[planType][billingPeriod]
        return {
          data: {
            estimateStripeSubscription: {
              seatCount: 16,
              unitPrice,
              estimatedTotal: unitPrice * 16,
              currency: 'usd',
            },
          },
        }
      }
      throw new Error('Unexpected query')
    })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    jest.clearAllMocks()
  })

  const render = async (pricingVersion = 2) => {
    await act(async () => {
      root.render(
        <organisationContext.Provider
          value={
            {
              activeOrganisation: { id: 'org-1', plan: 'EN', pricingVersion, role: {} },
            } as never
          }
        >
          <ModifySubscriptionDialog />
        </organisationContext.Provider>
      )
    })
  }

  const option = (text: string) =>
    Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find((el) =>
      el.textContent?.includes(text)
    )!
  const update = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
      button.textContent?.includes('Update subscription')
    )!

  test('each plan shows its price per seat, and the current plan and period are marked', async () => {
    await render()

    expect(option('Pro').textContent).toContain('$18.00 per seat / month')
    expect(option('Enterprise').textContent).toContain('$45.00 per seat / month')
    expect(option('Enterprise').textContent).toContain('Current')
    expect(option('Enterprise').getAttribute('aria-checked')).toBe('true')
    expect(option('Monthly').textContent).toContain('Current')
    expect(container.textContent).toContain('16 seats (members and Agents) × $45.00')
    expect(container.textContent).toContain('$720.00 / month')
  })

  test('nothing can be submitted until the plan or period changes', async () => {
    await render()

    expect(update().disabled).toBe(true)
  })

  test('the summary follows the choice, and the choice is what is submitted', async () => {
    await render()

    await act(async () => option('Pro').click())
    await act(async () => option('Yearly').click())

    expect(container.textContent).toContain('$180.00 per seat / year')
    expect(container.textContent).toContain('16 seats (members and Agents) × $180.00')
    expect(container.textContent).toContain('$2,880.00 / year')
    expect(update().disabled).toBe(false)

    await act(async () => update().click())

    expect(modify).toHaveBeenCalledWith(
      expect.objectContaining({
        variables: {
          organisationId: 'org-1',
          subscriptionId: 'sub_1',
          billingPeriod: 'YEARLY',
          planType: 'PRO',
        },
      })
    )
  })

  test('legacy pricing quotes no price, since a change moves it to the current price', async () => {
    await render(1)

    expect(container.textContent).not.toContain('$')
    expect(container.textContent).not.toContain('per seat')
    expect(
      (useQuery as jest.Mock).mock.calls
        .filter(([document]) => document === GetStripeSubscriptionEstimate)
        .every(([, options]) => options.skip)
    ).toBe(true)
  })

  test('a change Stripe refuses is reported as an error, not a success', async () => {
    modify.mockResolvedValue({
      data: { modifySubscription: { success: false, message: 'Stripe error: card declined' } },
    })
    await render()

    await act(async () => option('Pro').click())
    await act(async () => update().click())

    expect(toast.error).toHaveBeenCalledWith('Stripe error: card declined')
    expect(toast.success).not.toHaveBeenCalled()
  })
})
