import { ServiceType } from '@/apollo/graphql'
import GetServiceList from '@/graphql/queries/syncing/getServices.gql'
import { useQuery } from '@apollo/client'
import clsx from 'clsx'
import { FaArrowRight } from 'react-icons/fa'
import { ProviderIcon } from './ProviderIcon'

export const useSyncServices = (): ServiceType[] => {
  const { data } = useQuery(GetServiceList)
  return data?.services ?? []
}

/** The services a sync can send to, as tiles */
export const SyncServicePicker = ({
  onPick,
  disabled,
}: {
  onPick: (serviceId: string) => void
  disabled?: boolean
}) => {
  const services = useSyncServices()

  return (
    <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {services.map((service) => (
        <li key={service.id}>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onPick(service.id!)}
            className={clsx(
              'group flex w-full items-center gap-3 rounded-lg bg-zinc-100 px-3 py-2.5 text-left ring-1 ring-inset ring-neutral-500/20 transition-colors focus:outline-none dark:bg-zinc-800',
              'hover:bg-zinc-200/70 hover:ring-neutral-500/40 focus-visible:ring-2 focus-visible:ring-emerald-500/60 dark:hover:bg-zinc-700/50',
              'disabled:pointer-events-none disabled:opacity-60'
            )}
          >
            <span className="shrink-0 text-xl">
              <ProviderIcon providerId={service.id ?? ''} />
            </span>
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-zinc-900 dark:text-zinc-100">
              {service.name}
            </span>
            <FaArrowRight
              aria-hidden
              className="shrink-0 text-[10px] text-neutral-400 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
            />
          </button>
        </li>
      ))}
    </ul>
  )
}
