import { ActivatedPhaseLicenseType, PhaseLicenseType, PlanTier } from '@/apollo/graphql'
import { relativeTimeFromDates } from '@/utils/time'
import clsx from 'clsx'
import { MdVerified } from 'react-icons/md'

export const License = (props: {
  license: PhaseLicenseType | ActivatedPhaseLicenseType
  showExpiry: boolean
  size?: 'sm' | 'md'
}) => {
  const { license, showExpiry, size = 'md' } = props
  const small = size === 'sm'

  const planString = () => {
    if (license.plan === PlanTier.EnterprisePlan || license.plan === 'EN') return 'Enterprise'
    else if (license.plan === PlanTier.ProPlan || license.plan === 'PR') return 'Pro'
    else return license.plan
  }

  const isExpired = () => new Date() > new Date(license.expiresAt)

  return (
    <div
      className={clsx(
        'ring-1 ring-inset w-full flex items-center justify-between',
        small ? 'rounded-lg px-3 py-2.5 gap-3 flex-wrap sm:flex-nowrap' : 'rounded-lg p-4 gap-4',
        isExpired()
          ? 'ring-red-400/20 bg-red-400/20 dark:bg-red-400/10'
          : 'ring-emerald-400/20 bg-emerald-400/20 dark:bg-emerald-400/10'
      )}
    >
      <MdVerified
        className={clsx(
          'shrink-0',
          small ? 'text-xl' : 'text-2xl',
          isExpired() ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'
        )}
      />
      <div className={clsx('min-w-0', small ? 'flex-1' : 'w-full')}>
        <div
          className={clsx('flex items-center gap-2 font-semibold', small ? 'text-sm' : 'text-lg')}
        >
          Phase {planString()}
        </div>
        <div
          className={clsx(
            'font-mono text-neutral-500',
            small ? 'text-2xs truncate' : 'text-sm break-all'
          )}
        >
          {license.id}
        </div>
      </div>
      <div
        className={clsx(
          'text-neutral-500 flex flex-col items-end',
          small ? 'text-xs shrink-0' : 'w-full'
        )}
      >
        <div className={clsx(small && 'whitespace-nowrap')}>
          Issued to{' '}
          <span className="font-semibold text-zinc-900 dark:text-zinc-100">
            {license.customerName}
          </span>
        </div>
        {showExpiry && (
          <div
            className={clsx(
              'text-xs',
              small && 'whitespace-nowrap',
              isExpired() && 'text-red-600 dark:text-red-400'
            )}
          >
            {small &&
              license.seats != null &&
              `${license.seats} ${license.seats === 1 ? 'seat' : 'seats'} · `}
            {isExpired() ? 'Expired' : 'Expires'}{' '}
            <span title={new Date(license.expiresAt).toString()}>
              {relativeTimeFromDates(new Date(license.expiresAt))}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
