import {
  ApiOrganisationPlanChoices,
  BillingPeriodEnum,
  PlanTypeEnum,
  StripeSubscriptionDetails,
} from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import { PlanLabel } from '@/components/settings/organisation/PlanLabel'
import { organisationContext } from '@/contexts/organisationContext'
import { GetSubscriptionDetails } from '@/graphql/queries/billing/getSubscriptionDetails.gql'
import { GetStripeSubscriptionEstimate } from '@/graphql/queries/billing/getSubscriptionPrice.gql'
import { ModifyStripeSubscription } from '@/graphql/mutations/billing/modifySubscription.gql'
import { GetOrganisations } from '@/graphql/queries/getOrganisations.gql'
import { userHasPermission } from '@/utils/access/permissions'
import { useMutation, useQuery } from '@apollo/client'
import { RadioGroup } from '@headlessui/react'
import { useContext, useEffect, useRef, useState } from 'react'
import { FaCheck, FaCheckCircle, FaCog } from 'react-icons/fa'
import { toast } from 'react-toastify'
import clsx from 'clsx'

const PLANS = [
  { type: PlanTypeEnum.Pro, label: ApiOrganisationPlanChoices.Pr },
  { type: PlanTypeEnum.Enterprise, label: ApiOrganisationPlanChoices.En },
]

const PERIODS = [
  { value: BillingPeriodEnum.Monthly, label: 'Monthly', unit: 'month' },
  { value: BillingPeriodEnum.Yearly, label: 'Yearly', unit: 'year' },
]

const money = (amount?: number | null) =>
  amount == null
    ? '—'
    : `$${amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

function CurrentTag() {
  return (
    <span className="rounded-full bg-neutral-500/10 px-1.5 py-0.5 text-2xs font-medium text-neutral-500">
      Current
    </span>
  )
}

export const ModifySubscriptionDialog = () => {
  const { activeOrganisation } = useContext(organisationContext)

  const [modifySubscription, { loading: modifyIsPending }] = useMutation(ModifyStripeSubscription)

  const dialogRef = useRef<{ closeModal: () => void }>(null)

  // Permission checks
  const userCanReadBilling = activeOrganisation
    ? userHasPermission(activeOrganisation.role?.permissions, 'Billing', 'read')
    : false

  const userCanUpdateBilling = activeOrganisation
    ? userHasPermission(activeOrganisation.role?.permissions, 'Billing', 'update')
    : false

  const { data } = useQuery(GetSubscriptionDetails, {
    variables: { organisationId: activeOrganisation?.id },
    skip: !activeOrganisation || !userCanReadBilling,
  })

  const subscriptionData: StripeSubscriptionDetails | undefined =
    data?.stripeSubscriptionDetails ?? undefined

  const [open, setOpen] = useState(false)
  const [billingPeriod, setBillingPeriod] = useState<BillingPeriodEnum | null>(null)
  const [planType, setPlanType] = useState<PlanTypeEnum | null>(null)

  useEffect(() => {
    if (subscriptionData) {
      setBillingPeriod(subscriptionData.billingPeriod!)
      setPlanType(subscriptionData.planType!)
    }
  }, [subscriptionData])

  // Legacy pricing is graduated, but a change moves the subscription to the current price, so
  // no price is quoted there
  const showPrices = activeOrganisation?.pricingVersion === 2

  // The price of each plan for the chosen billing period, for the organisation's seats
  const estimateFor = (plan: PlanTypeEnum) => ({
    variables: { organisationId: activeOrganisation?.id!, planType: plan, billingPeriod },
    skip: !open || !showPrices || !activeOrganisation || !billingPeriod || !userCanReadBilling,
    fetchPolicy: 'cache-and-network' as const,
  })
  const { data: proEstimate } = useQuery(
    GetStripeSubscriptionEstimate,
    estimateFor(PlanTypeEnum.Pro)
  )
  const { data: enterpriseEstimate } = useQuery(
    GetStripeSubscriptionEstimate,
    estimateFor(PlanTypeEnum.Enterprise)
  )
  const estimates = {
    [PlanTypeEnum.Pro]: proEstimate?.estimateStripeSubscription,
    [PlanTypeEnum.Enterprise]: enterpriseEstimate?.estimateStripeSubscription,
  }

  const handleModifySubscription = async () => {
    const result = await modifySubscription({
      variables: {
        organisationId: activeOrganisation?.id,
        subscriptionId: subscriptionData!.subscriptionId,
        billingPeriod,
        planType,
      },
      refetchQueries: [
        { query: GetSubscriptionDetails, variables: { organisationId: activeOrganisation?.id } },
        { query: GetOrganisations },
      ],
    })

    const response = result.data?.modifySubscription
    if (!response?.success) {
      toast.error(response?.message || 'Your subscription could not be updated')
      return
    }
    toast.success('Your subscription has been updated!')
    dialogRef.current?.closeModal()
  }

  const currentPlanType: PlanTypeEnum = subscriptionData?.planType!
  const currentBillingPeriod: BillingPeriodEnum = subscriptionData?.billingPeriod!

  const subscriptionChanged = planType !== currentPlanType || billingPeriod !== currentBillingPeriod

  const reset = () => {
    setPlanType(currentPlanType)
    setBillingPeriod(currentBillingPeriod)
  }

  const handleClose = () => {
    reset()
    dialogRef.current?.closeModal()
  }

  const unit = PERIODS.find((period) => period.value === billingPeriod)?.unit ?? 'month'
  const selected = planType ? estimates[planType] : undefined

  if (!userCanReadBilling && !userCanUpdateBilling) return <></>

  return (
    <GenericDialog
      ref={dialogRef}
      buttonContent={
        <>
          <FaCog /> Modify
        </>
      }
      buttonVariant="secondary"
      title="Modify subscription"
      onOpen={() => setOpen(true)}
      onClose={() => {
        reset()
        setOpen(false)
      }}
    >
      <div className="space-y-5 pt-2">
        <p className="text-sm text-neutral-500">
          Your organisation is on <PlanLabel plan={activeOrganisation?.plan!} size="sm" />, billed{' '}
          {currentBillingPeriod?.toLowerCase()}. Choose a plan and how often to pay.
        </p>

        <RadioGroup value={planType} onChange={setPlanType} className="space-y-2">
          <RadioGroup.Label className="text-xs font-medium text-neutral-500">Plan</RadioGroup.Label>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {PLANS.map((plan) => {
              const estimate = estimates[plan.type]
              return (
                <RadioGroup.Option
                  key={plan.type}
                  value={plan.type}
                  className={({ checked, active }) =>
                    clsx(
                      'cursor-pointer rounded-xl border p-3 transition focus:outline-none',
                      checked
                        ? 'border-emerald-500 bg-emerald-500/5 ring-1 ring-emerald-500'
                        : 'border-neutral-500/20 bg-white/50 hover:border-neutral-500/40 dark:bg-zinc-800/50',
                      active && 'ring-2 ring-emerald-500/30 ring-offset-1 ring-offset-transparent'
                    )
                  }
                >
                  {({ checked }) => (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2">
                          <PlanLabel plan={plan.label} />
                          {plan.type === currentPlanType && <CurrentTag />}
                        </span>
                        {checked && (
                          <FaCheckCircle aria-hidden="true" className="shrink-0 text-emerald-500" />
                        )}
                      </div>
                      {showPrices && (
                        <div className="text-sm text-zinc-900 dark:text-zinc-100">
                          <span className="font-semibold tabular-nums">
                            {money(estimate?.unitPrice)}
                          </span>{' '}
                          <span className="text-xs text-neutral-500">per seat / {unit}</span>
                        </div>
                      )}
                    </div>
                  )}
                </RadioGroup.Option>
              )
            })}
          </div>
        </RadioGroup>

        <RadioGroup value={billingPeriod} onChange={setBillingPeriod} className="space-y-2">
          <RadioGroup.Label className="text-xs font-medium text-neutral-500">
            Billing period
          </RadioGroup.Label>
          <div className="flex w-full gap-1 rounded-lg bg-neutral-500/10 p-1">
            {PERIODS.map((period) => (
              <RadioGroup.Option
                key={period.value}
                value={period.value}
                className={({ checked, active }) =>
                  clsx(
                    'flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-md px-3 py-1.5 text-sm transition focus:outline-none',
                    checked
                      ? 'bg-white font-medium text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-100'
                      : 'text-neutral-500 hover:text-zinc-900 dark:hover:text-zinc-100',
                    active && 'ring-2 ring-emerald-500/30'
                  )
                }
              >
                {period.label}
                {period.value === currentBillingPeriod && <CurrentTag />}
              </RadioGroup.Option>
            ))}
          </div>
        </RadioGroup>

        {showPrices && (
          <div className="rounded-lg bg-neutral-500/5 px-3 py-2.5 ring-1 ring-inset ring-neutral-500/20">
            <div className="flex items-baseline justify-between gap-4">
              <span className="text-xs text-neutral-500">
                {selected
                  ? `${selected.seatCount} ${selected.seatCount === 1 ? 'seat' : 'seats'} (members and Agents) × ${money(selected.unitPrice)}`
                  : 'Estimating…'}
              </span>
              <span className="text-sm text-zinc-900 dark:text-zinc-100">
                <span className="font-semibold tabular-nums">
                  {money(selected?.estimatedTotal)}
                </span>{' '}
                <span className="text-xs text-neutral-500">/ {unit}</span>
              </span>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between">
          <Button variant="secondary" onClick={handleClose}>
            Cancel
          </Button>
          <Button
            onClick={handleModifySubscription}
            disabled={!subscriptionChanged}
            isLoading={modifyIsPending}
            variant="primary"
            icon={subscriptionChanged ? FaCheck : undefined}
          >
            Update subscription
          </Button>
        </div>
      </div>
    </GenericDialog>
  )
}
