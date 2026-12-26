import { organisationContext } from '@/contexts/organisationContext'
import { GetOrganisationPlan } from '@/graphql/queries/organisation/getOrganisationPlan.gql'
import { GetOrgLicense } from '@/graphql/queries/organisation/getOrganisationLicense.gql'
import { useQuery } from '@apollo/client'
import { ReactNode, useContext } from 'react'
import { PlanLabel } from './PlanLabel'
import Spinner from '@/components/common/Spinner'
import { Button } from '@/components/common/Button'
import Link from 'next/link'
import { agentsPath } from '@/utils/agents/routes'
import { ActivatedPhaseLicenseType, ApiOrganisationPlanChoices } from '@/apollo/graphql'
import { isCloudHosted } from '@/utils/appConfig'
import { LogoWordMark } from '@/components/common/LogoWordMark'
import { License } from '../../../ee/billing/License'
import { useSearchParams } from 'next/navigation'
import { PostCheckoutScreen } from '@/ee/billing/PostCheckoutScreen'
import { UpsellDialog } from './UpsellDialog'
import { MigratePricingDialog } from '../../../ee/billing/MigratePricing'
import { userHasPermission } from '@/utils/access/permissions'
import clsx from 'clsx'
import { StripeBillingInfo } from '../../../ee/billing/StripeBillingInfo'
import { agentCardSurface } from '@/components/agents/AgentUI'
import {
  ManageLink,
  QuotaBadge,
  QuotaMeter,
  SeatLegend,
  SeatMeter,
  SeatSegment,
  SectionHeader,
} from './PlanUsage'

function UsageRow({
  label,
  detail,
  children,
}: {
  label: string
  detail?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="grid gap-2 px-4 py-3.5 sm:grid-cols-[11rem_1fr] sm:gap-6">
      <div>
        <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">{label}</div>
        {detail && <div className="mt-0.5 text-xs text-neutral-500">{detail}</div>}
      </div>
      <div className="min-w-0 space-y-2.5">{children}</div>
    </div>
  )
}

export const PlanInfo = () => {
  const { activeOrganisation } = useContext(organisationContext)

  const userCanUpdateBilling = activeOrganisation
    ? userHasPermission(activeOrganisation.role?.permissions, 'Billing', 'update')
    : false

  const searchParams = useSearchParams()

  const { loading, data } = useQuery(GetOrganisationPlan, {
    variables: { organisationId: activeOrganisation?.id },
    skip: !activeOrganisation,
    fetchPolicy: 'cache-and-network',
  })

  const { data: licenseData } = useQuery(GetOrgLicense, {
    variables: { organisationId: activeOrganisation?.id },
    skip: !activeOrganisation,
    fetchPolicy: 'cache-and-network',
  })

  const license: ActivatedPhaseLicenseType | null = licenseData?.organisationLicense || null

  if (loading || !activeOrganisation || !data?.organisationPlan)
    return (
      <div className="flex items-center justify-center p-40 mx-auto">
        <Spinner size="md" />
      </div>
    )

  const plan = data.organisationPlan
  const isFree = activeOrganisation.plan === ApiOrganisationPlanChoices.Fr
  // The limit the backend enforces: a license's seats, Free Cloud's cap, or none
  const seatLimit: number | null = plan.seatLimit ?? null
  const seatsUsed = plan.seatsUsed?.total ?? 0

  // Agents take seats on Pro and Enterprise; service accounts on legacy pricing and on Free
  const agentsTakeSeats = !isFree
  const serviceAccountsTakeSeats = activeOrganisation.pricingVersion !== 2 || isFree
  const seatSegments: SeatSegment[] = [
    {
      key: 'members',
      label: 'Members',
      count: plan.seatsUsed?.users ?? 0,
      color: 'bg-emerald-500',
      href: `/${activeOrganisation.name}/access/members`,
    },
    ...(serviceAccountsTakeSeats
      ? [
          {
            key: 'service-accounts',
            label: 'Service accounts',
            count: plan.seatsUsed?.serviceAccounts ?? 0,
            color: 'bg-violet-500',
            href: `/${activeOrganisation.name}/access/service-accounts`,
          },
        ]
      : []),
    ...(agentsTakeSeats
      ? [
          {
            key: 'agents',
            label: 'Agents',
            count: plan.seatsUsed?.agents ?? 0,
            color: 'bg-sky-500',
            href: agentsPath(activeOrganisation.name),
          },
        ]
      : []),
  ]

  // Paid Cloud bills every seat in use, so its bar shows how they divide; elsewhere, without
  // a limit, a full bar would read as full
  const billedPerSeat = isCloudHosted() && !isFree && seatLimit == null
  const showSeatMeter = seatLimit != null || billedPerSeat

  const seatCaption =
    seatLimit != null
      ? `${seatsUsed} of ${seatLimit} seats used`
      : billedPerSeat
        ? `${seatsUsed} ${seatsUsed === 1 ? 'seat' : 'seats'} in use`
        : `${seatsUsed} ${seatsUsed === 1 ? 'seat' : 'seats'} used, no seat limit`

  const seatHint = agentsTakeSeats
    ? `Members${serviceAccountsTakeSeats ? ', service accounts' : ''} and Agents`
    : 'Members and service accounts'

  const limits = [
    // A valid license lifts the environment cap
    plan.maxEnvsPerApp && !(license && new Date(license.expiresAt) > new Date())
      ? `${plan.maxEnvsPerApp} environments per app`
      : null,
    plan.maxWorkflowsPerAgent ? `${plan.maxWorkflowsPerAgent} Workflows per Agent` : null,
  ].filter(Boolean)

  const appsCaption = `${plan.appCount}${plan.maxApps ? ` of ${plan.maxApps}` : ''} ${
    plan.appCount === 1 && !plan.maxApps ? 'app' : 'apps'
  }`

  return (
    <div className="space-y-8">
      <div className="space-y-3">
        <SectionHeader title="Plan" description="Your organisation's plan and license" />
        <div className={clsx(agentCardSurface(), 'space-y-4 p-4')}>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 space-y-1">
              {/* The logo and plan as the sidebar shows them */}
              <div className="flex items-center gap-1.5">
                <LogoWordMark className="w-20 fill-black dark:fill-white" />
                <PlanLabel plan={activeOrganisation.plan} size="sm" />
              </div>
              <div className="text-xs text-neutral-500">
                {isCloudHosted() ? 'Phase Cloud' : 'Self-hosted'}
              </div>
            </div>
            <div className="flex items-center gap-2">
              {isCloudHosted() &&
                activeOrganisation.plan === ApiOrganisationPlanChoices.En &&
                activeOrganisation.pricingVersion === 1 && <MigratePricingDialog />}
              {activeOrganisation.plan !== ApiOrganisationPlanChoices.En && (
                <>
                  <Link href="https://phase.dev/pricing" target="_blank" rel="noreferrer">
                    <Button variant="secondary">
                      <div className="whitespace-nowrap">Compare plans</div>
                    </Button>
                  </Link>
                  {userCanUpdateBilling && <UpsellDialog buttonLabel="Upgrade" />}
                </>
              )}
            </div>
          </div>
          {license && <License license={license} showExpiry size="sm" />}
          {isCloudHosted() && <StripeBillingInfo />}
        </div>
      </div>

      <div className="space-y-3">
        <SectionHeader
          title="Usage"
          description="Seats, apps and Agents your organisation uses on its plan"
        />
        <div className={clsx(agentCardSurface(), 'divide-y divide-neutral-500/20')}>
          <UsageRow label="Seats" detail={seatHint}>
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm tabular-nums text-zinc-900 dark:text-zinc-100">
                {seatCaption}
              </span>
              <QuotaBadge used={seatsUsed} limit={seatLimit} />
            </div>
            {showSeatMeter && <SeatMeter segments={seatSegments} limit={seatLimit} />}
            <SeatLegend segments={seatSegments} limit={seatLimit} />
          </UsageRow>
          <UsageRow label="Apps">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm tabular-nums text-zinc-900 dark:text-zinc-100">
                {appsCaption}
              </span>
              <div className="flex items-center gap-3">
                <QuotaBadge used={plan.appCount ?? 0} limit={plan.maxApps} />
                <ManageLink href={`/${activeOrganisation.name}/apps`} />
              </div>
            </div>
            {plan.maxApps ? <QuotaMeter used={plan.appCount ?? 0} limit={plan.maxApps} /> : null}
          </UsageRow>
          {isFree && plan.maxAgents != null && (
            <UsageRow label="Agents" detail="Free plan limit">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm tabular-nums text-zinc-900 dark:text-zinc-100">
                  {`${plan.agentCount} of ${plan.maxAgents} Agents`}
                </span>
                <div className="flex items-center gap-3">
                  <QuotaBadge used={plan.agentCount ?? 0} limit={plan.maxAgents} />
                  <ManageLink href={agentsPath(activeOrganisation.name)} />
                </div>
              </div>
              <QuotaMeter used={plan.agentCount ?? 0} limit={plan.maxAgents} color="bg-sky-500" />
            </UsageRow>
          )}
          {limits.length > 0 && (
            <UsageRow label="Plan limits">
              <div className="text-sm text-neutral-500">Up to {limits.join(' and ')}</div>
            </UsageRow>
          )}
        </div>
      </div>

      {searchParams?.get('stripe_session_id') && (
        <PostCheckoutScreen
          stripeSessionId={searchParams.get('stripe_session_id')!}
          organisationId={activeOrganisation.id}
        />
      )}
    </div>
  )
}
