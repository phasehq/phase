import {
  ApiOrganisationPlanChoices,
  PaymentMethodDetails,
  StripeSubscriptionDetails,
} from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import GenericDialog from '@/components/common/GenericDialog'
import Spinner from '@/components/common/Spinner'
import { organisationContext } from '@/contexts/organisationContext'
import { ThemeContext } from '@/contexts/themeContext'
import { GetSubscriptionDetails } from '@/graphql/queries/billing/getSubscriptionDetails.gql'
import { DeleteStripePaymentMethod } from '@/graphql/mutations/billing/deletePaymentMethod.gql'
import { CancelStripeSubscription } from '@/graphql/mutations/billing/cancelProSubscription.gql'
import { ResumeStripeSubscription } from '@/graphql/mutations/billing/resumeProSubscription.gql'
import { SetDefaultStripePaymentMethodOp } from '@/graphql/mutations/billing/setDefaultPaymentMethod.gql'
import { GetOrganisations } from '@/graphql/queries/getOrganisations.gql'
import { relativeTimeFromDates } from '@/utils/time'
import { useLazyQuery, useMutation, useQuery } from '@apollo/client'
import { useContext, useRef } from 'react'
import {
  FaCheckCircle,
  FaCreditCard,
  FaExclamationTriangle,
  FaExternalLinkAlt,
  FaPlay,
  FaTimes,
  FaTrash,
} from 'react-icons/fa'
import {
  SiAmericanexpress,
  SiDinersclub,
  SiDiscover,
  SiJcb,
  SiMastercard,
  SiVisa,
} from 'react-icons/si'
import { toast } from 'react-toastify'
import { MdError, MdVerified } from 'react-icons/md'
import clsx from 'clsx'
import { userHasPermission } from '@/utils/access/permissions'
import { loadStripe, StripeElementsOptions } from '@stripe/stripe-js'
import { Elements } from '@stripe/react-stripe-js'
import { AddPaymentMethodDialog, AddPaymentMethodForm } from './AddPaymentMethodForm'
import { ModifySubscriptionDialog } from './ModifySubscriptionDialog'
import { StripeCustomerPortalLink } from './StripeCustomerPortalLink'
import { BILLING_ISSUE_MESSAGES, useBillingIssue } from './billingIssue'

const BrandIcon = ({ brand }: { brand?: string }) => {
  switch (brand) {
    case 'visa':
      return <SiVisa className="shrink-0 text-[#0000ff]" />
    case 'mastercard':
      return <SiMastercard className="shrink-0 text-red-600" />
    case 'amex':
    case 'american_express':
      return <SiAmericanexpress className="shrink-0 text-blue-500" />
    case 'discover':
      return <SiDiscover className="shrink-0 text-orange-500" />
    case 'diners':
    case 'diners_club':
      return <SiDinersclub className="shrink-0 text-green-500" />
    case 'jcb':
      return <SiJcb className="shrink-0 text-purple-500" />
    default:
      return <FaCreditCard className="shrink-0 text-neutral-500" />
  }
}

const HiddenCardDigits = ({ brand }: { brand?: string }) => {
  switch (brand) {
    case 'visa':
    case 'mastercard':
    case 'discover':
    case 'jcb':
    case 'diners':
    case 'diners_club':
      // Format: **** **** ****
      return <span className="text-neutral-500">**** **** **** </span>
    case 'amex':
    case 'american_express':
      // Format: **** ****** *
      return <span className="text-neutral-500">**** ****** *</span>
    default:
      // Generic format: **** **** ****
      return <span className="text-neutral-500">**** **** **** </span>
  }
}

const DeletePaymentMethodDialog = ({ paymentMethodId }: { paymentMethodId: string }) => {
  const { activeOrganisation } = useContext(organisationContext)

  const dialogRef = useRef<{ closeModal: () => void }>(null)

  const [deletePaymentMethod, { loading }] = useMutation(DeleteStripePaymentMethod)

  const handleDelete = async () =>
    await deletePaymentMethod({
      variables: { paymentMethodId, organisationId: activeOrganisation!.id },
      refetchQueries: [
        { query: GetSubscriptionDetails, variables: { organisationId: activeOrganisation?.id } },
      ],
    }).then(() => {
      toast.success('Deleted payment method')
      if (dialogRef.current) dialogRef.current.closeModal()
    })

  return (
    <GenericDialog
      title="Delete payment method"
      buttonContent={
        <>
          <FaTrash /> Delete
        </>
      }
      buttonVariant="danger"
      ref={dialogRef}
    >
      <div>
        <p className="text-neutral-500 py-4">
          Are you sure you want to delete this payment method?
        </p>
        <div className="flex items-center justify-end">
          <Button variant="danger" onClick={handleDelete} isLoading={loading}>
            Delete
          </Button>
        </div>
      </div>
    </GenericDialog>
  )
}

const ResumeSubscription = ({
  subscriptionData,
}: {
  subscriptionData: StripeSubscriptionDetails
}) => {
  const { activeOrganisation } = useContext(organisationContext)
  const { resolvedTheme } = useContext(ThemeContext)

  const elementsOptions: StripeElementsOptions = {
    mode: 'setup',
    currency: 'usd',
    setupFutureUsage: 'off_session',
    payment_method_types: ['card'],
    appearance: {
      theme: resolvedTheme === 'dark' ? 'night' : 'stripe',
      variables: {
        colorPrimary: '#10b981',
      },
    },
  }

  const stripePromise = loadStripe(process.env.NEXT_PUBLIC_STRIPE_PUBLIC_KEY!)

  const paymentMethodExists = subscriptionData.paymentMethods!.length > 0

  const [resumeSubscription, { loading: resumeIsPending }] = useMutation(ResumeStripeSubscription)

  const handleResumeSubscription = async () => {
    if (subscriptionData?.cancelAtPeriodEnd) {
      await resumeSubscription({
        variables: {
          organisationId: activeOrganisation?.id,
          subscriptionId: subscriptionData.subscriptionId,
        },
        refetchQueries: [
          { query: GetSubscriptionDetails, variables: { organisationId: activeOrganisation?.id } },
          { query: GetOrganisations },
        ],
      })
      toast.success('Resumed subscription')
    }
  }

  if (paymentMethodExists)
    return (
      <Button
        variant="primary"
        onClick={handleResumeSubscription}
        isLoading={resumeIsPending}
        title="Resume subscription"
        icon={FaPlay}
      >
        Resume
      </Button>
    )
  else
    return (
      <GenericDialog
        title="Resume subscription"
        buttonVariant="primary"
        buttonContent={
          <>
            <FaPlay /> Resume
          </>
        }
      >
        <div>
          <div className="py-4">Please add a payment method to resume your subscription.</div>
          <Elements stripe={stripePromise} options={elementsOptions}>
            <AddPaymentMethodForm onSuccess={handleResumeSubscription} />
          </Elements>
        </div>
      </GenericDialog>
    )
}

const ManagePaymentMethodsDialog = () => {
  const { activeOrganisation } = useContext(organisationContext)

  const { data, loading } = useQuery(GetSubscriptionDetails, {
    variables: { organisationId: activeOrganisation?.id },
    skip: !activeOrganisation,
  })

  const subscriptionData: StripeSubscriptionDetails | undefined =
    data?.stripeSubscriptionDetails ?? undefined

  const userCanDeleteBilling = activeOrganisation
    ? userHasPermission(activeOrganisation.role?.permissions, 'Billing', 'delete')
    : false

  const allowDelete =
    userCanDeleteBilling &&
    (subscriptionData?.paymentMethods!.length! > 1 ||
      subscriptionData?.cancelAtPeriodEnd ||
      activeOrganisation?.plan === ApiOrganisationPlanChoices.Fr)

  const [getSubscriptionDetails] = useLazyQuery(GetSubscriptionDetails)
  const [setDefaultPaymentMethod, { loading: setDefaultPending }] = useMutation(
    SetDefaultStripePaymentMethodOp
  )

  const refetchSubscription = async () => {
    await getSubscriptionDetails({
      variables: { organisationId: activeOrganisation?.id },
      fetchPolicy: 'cache-and-network',
    })
  }

  const handleSetDefaultPaymentMethod = async (paymentMethodId: string) => {
    await setDefaultPaymentMethod({
      variables: { organisationId: activeOrganisation?.id, paymentMethodId },
      refetchQueries: [
        { query: GetSubscriptionDetails, variables: { organisationId: activeOrganisation?.id } },
      ],
    })
    toast.success('Updated default payment method')
  }

  if (loading || !subscriptionData)
    return (
      <div className="flex items-center justify-center p-40 mx-auto">
        <Spinner size="md" />
      </div>
    )

  const PaymentMethodCard = ({ paymentMethod }: { paymentMethod: PaymentMethodDetails }) => {
    const { isDefault } = paymentMethod

    return (
      <div
        key={paymentMethod!.id}
        className={clsx(
          'p-4 rounded-lg  flex items-center justify-between shadow-sm group relative',
          isDefault
            ? 'bg-emerald-100 dark:bg-emerald-400/10 ring-1 ring-inset ring-emerald-400/20'
            : 'bg-zinc-100 dark:bg-zinc-800 ring-1 ring-inset ring-neutral-500/20'
        )}
      >
        {/* Payment Info */}
        <div className="flex items-center gap-4">
          <div className="flex flex-col gap-2 items-start">
            <div className="text-lg font-medium flex items-center gap-6 text-zinc-900 dark:text-zinc-100">
              <div className="text-4xl">
                <BrandIcon brand={paymentMethod?.brand!} />
              </div>
              <span className="font-mono">
                <HiddenCardDigits brand={paymentMethod.brand!} />
                {paymentMethod?.last4}
              </span>
            </div>
            <div className="text-sm text-neutral-500">
              Expires {paymentMethod?.expMonth}/{paymentMethod?.expYear}
            </div>
          </div>
        </div>

        {/* Actions */}
        <div className="flex items-center gap-3">
          {paymentMethod?.isDefault && (
            <div className="px-2 py-1 text-2xs font-semibold text-emerald-700 bg-emerald-200 rounded-md dark:text-emerald-200 dark:bg-emerald-700 flex items-center gap-2 absolute top-0 right-0 origin-bottom-right">
              <FaCheckCircle /> Default
            </div>
          )}

          {subscriptionData?.paymentMethods!.length > 1 && !paymentMethod?.isDefault && (
            <div className="opacity-0 group-hover:opacity-100 transition ease">
              <Button
                variant="secondary"
                onClick={() => handleSetDefaultPaymentMethod(paymentMethod?.id!)}
                isLoading={setDefaultPending}
              >
                Set as Default
              </Button>
            </div>
          )}
          {allowDelete && (
            <div className="opacity-0 group-hover:opacity-100 transition ease">
              <DeletePaymentMethodDialog paymentMethodId={paymentMethod?.id!} />
            </div>
          )}
        </div>
      </div>
    )
  }

  if (
    activeOrganisation?.plan === ApiOrganisationPlanChoices.Fr &&
    subscriptionData?.paymentMethods?.length === 0
  )
    return <></>

  return (
    <GenericDialog
      buttonContent={
        <>
          <FaCreditCard /> Manage payment methods
        </>
      }
      buttonVariant="secondary"
      title="Manage payment methods"
    >
      <div className="space-y-2">
        <div className="text-neutral-500 text-sm">
          Add or remove payment methods, and manage your default payment method
        </div>
        <div className="space-y-4 py-4">
          {subscriptionData?.paymentMethods?.map((paymentMethod, index) => (
            <PaymentMethodCard key={paymentMethod!.id} paymentMethod={paymentMethod!} />
          ))}
        </div>

        {activeOrganisation?.plan !== ApiOrganisationPlanChoices.Fr && (
          <div className="flex justify-end">
            <AddPaymentMethodDialog onSuccess={refetchSubscription} />
          </div>
        )}
      </div>
    </GenericDialog>
  )
}

const CancelSubscriptionDialog = ({ subscriptionId }: { subscriptionId: string }) => {
  const { activeOrganisation } = useContext(organisationContext)

  const planName = activeOrganisation?.plan === ApiOrganisationPlanChoices.En ? 'Enterprise' : 'Pro'

  const dialogRef = useRef<{ closeModal: () => void }>(null)

  const [cancelSubscription, { loading }] = useMutation(CancelStripeSubscription)

  const handleCancelSubscription = async () =>
    await cancelSubscription({
      variables: { subscriptionId, organisationId: activeOrganisation!.id },
      refetchQueries: [
        { query: GetSubscriptionDetails, variables: { organisationId: activeOrganisation?.id } },
        { query: GetOrganisations },
      ],
    }).then(() => {
      toast.success('Cancelled subscription')
      if (dialogRef.current) dialogRef.current.closeModal()
    })

  return (
    <GenericDialog
      title="Cancel subscription"
      buttonContent={
        <>
          <FaTimes /> Cancel
        </>
      }
      buttonVariant="danger"
      ref={dialogRef}
    >
      <div>
        <div className="py-4">
          <p className="text-neutral-500">
            Are you sure you want to cancel your Phase {planName} subscription? You will lose access
            to all current and future Phase {planName} features at the end of the current billing
            cycle.
          </p>
        </div>
        <div className="flex items-center justify-end">
          <Button
            variant="danger"
            onClick={handleCancelSubscription}
            icon={FaTimes}
            isLoading={loading}
          >
            Cancel subscription
          </Button>
        </div>
      </div>
    </GenericDialog>
  )
}

export const StripeBillingInfo = () => {
  const { activeOrganisation } = useContext(organisationContext)

  // Permission checks
  const userCanReadBilling = activeOrganisation
    ? userHasPermission(activeOrganisation.role?.permissions, 'Billing', 'read')
    : false

  const userCanUpdateBilling = activeOrganisation
    ? userHasPermission(activeOrganisation.role?.permissions, 'Billing', 'update')
    : false

  const { data, loading } = useQuery(GetSubscriptionDetails, {
    variables: { organisationId: activeOrganisation?.id },
    skip: !activeOrganisation || !userCanReadBilling,
  })

  const billingIssue = useBillingIssue()

  const subscriptionData: StripeSubscriptionDetails | undefined =
    data?.stripeSubscriptionDetails ?? undefined

  const defaultPaymentMethod =
    subscriptionData?.paymentMethods!.length === 1
      ? subscriptionData?.paymentMethods[0]
      : subscriptionData?.paymentMethods!.find((paymentMethod) => paymentMethod?.isDefault)

  const cancelled = !!subscriptionData?.cancelAtPeriodEnd
  const isPaid = activeOrganisation?.plan !== ApiOrganisationPlanChoices.Fr

  // The status's colour: a paid plan in good standing, cancelled, or with a payment problem
  const statusTone = billingIssue
    ? { dot: 'bg-red-500', text: 'text-red-600 dark:text-red-400' }
    : cancelled
      ? { dot: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' }
      : isPaid
        ? { dot: 'bg-emerald-500', text: 'text-neutral-500' }
        : { dot: 'bg-neutral-500', text: 'text-neutral-500' }

  const statusLabel = billingIssue
    ? BILLING_ISSUE_MESSAGES[billingIssue.status].title
    : cancelled
      ? 'Cancelled'
      : (subscriptionData?.status ?? '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())

  if (!userCanReadBilling) return <></>

  if (loading || !subscriptionData)
    return (
      <div className="flex items-center justify-center py-3">
        <Spinner size="sm" />
      </div>
    )

  const details = (
    <div className="min-w-0 space-y-0.5">
      <div className="flex items-center gap-2.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
        {subscriptionData.planName}
        {isPaid && statusLabel && (
          <span
            className={clsx(
              'flex items-center gap-1.5 text-xs font-normal whitespace-nowrap',
              statusTone.text
            )}
          >
            <span className={clsx('size-1.5 rounded-full', statusTone.dot)} />
            {statusLabel}
          </span>
        )}
      </div>

      {isPaid && (
        <>
          <div className="text-xs text-neutral-500">
            Billing cycle {new Date(subscriptionData.currentPeriodStart! * 1000).toDateString()}
            {' \u2013 '}
            {new Date(subscriptionData.currentPeriodEnd! * 1000).toDateString()}
          </div>

          {billingIssue ? (
            <div className="flex items-center gap-1.5 text-xs font-medium text-red-600 dark:text-red-400">
              <FaExclamationTriangle className="shrink-0" />
              <span>{BILLING_ISSUE_MESSAGES[billingIssue.status].detail}</span>
            </div>
          ) : (
            <div className="flex items-center gap-1 text-xs text-neutral-500">
              {!cancelled
                ? `Next payment ${relativeTimeFromDates(new Date(subscriptionData.renewalDate! * 1000))} for $${(subscriptionData.nextPaymentAmount! / 100).toFixed(2)}`
                : `Ends ${relativeTimeFromDates(new Date(subscriptionData.cancelAt! * 1000))}`}
              {!cancelled && defaultPaymentMethod && (
                <span className="flex items-center gap-1.5">
                  {` on card ending in ${defaultPaymentMethod.last4}`}
                  <BrandIcon brand={defaultPaymentMethod.brand!} />
                </span>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )

  const actions = userCanUpdateBilling && (
    <div className="flex flex-wrap items-center gap-2 sm:justify-end">
      {billingIssue?.invoiceUrl && (
        <Button
          variant="danger"
          icon={FaExternalLinkAlt}
          onClick={() => window.open(billingIssue.invoiceUrl!, '_blank', 'noopener,noreferrer')}
        >
          Pay invoice
        </Button>
      )}
      {isPaid && !cancelled && <ModifySubscriptionDialog />}
      <StripeCustomerPortalLink />
      {isPaid &&
        (!cancelled ? (
          <CancelSubscriptionDialog subscriptionId={subscriptionData?.subscriptionId!} />
        ) : (
          <ResumeSubscription subscriptionData={subscriptionData} />
        ))}
    </div>
  )

  return (
    <div className="flex w-full flex-col gap-3 rounded-lg border border-neutral-500/20 bg-neutral-500/5 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-center gap-3">
        {/* A payment problem is a warning, not a verified plan */}
        {billingIssue ? (
          <MdError className="shrink-0 text-xl text-red-500" />
        ) : (
          <MdVerified
            className={clsx(
              'shrink-0 text-xl',
              cancelled ? 'text-amber-500' : isPaid ? 'text-emerald-500' : 'text-neutral-500'
            )}
          />
        )}
        {details}
      </div>
      {actions}
    </div>
  )
}
