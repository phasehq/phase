'use client'

import { organisationContext } from '@/contexts/organisationContext'
import { Fragment, useContext, useState, use } from 'react'
import GetOrganisationSyncs from '@/graphql/queries/syncing/GetOrgSyncs.gql'
import { useQuery } from '@apollo/client'
import { AppType, EnvironmentSyncType } from '@/apollo/graphql'
import { SyncList } from '@/components/syncing/SyncList'
import { syncsDetail } from '@/components/syncing/EnvSyncsMenu'
import { Button } from '@/components/common/Button'
import { Menu, Transition } from '@headlessui/react'
import { FaArrowRight, FaBan, FaCubes, FaPlus, FaSearch, FaTimesCircle } from 'react-icons/fa'
import clsx from 'clsx'
import Link from 'next/link'
import { userHasPermission } from '@/utils/access/permissions'
import { EmptyState } from '@/components/common/EmptyState'
import Spinner from '@/components/common/Spinner'
import { AppsView } from '@/components/apps/AppsView'
import { MdSearchOff } from 'react-icons/md'
import { MENU_LIT, MENU_SURFACE } from '@/components/common/menuStyles'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export default function Integrations(props: { params: Promise<{ team: string }> }) {
  const params = use(props.params)
  const { activeOrganisation: organisation } = useContext(organisationContext)

  // permissions
  const userCanReadIntegrationCredentials = organisation
    ? userHasPermission(organisation.role?.permissions, 'IntegrationCredentials', 'read')
    : false

  const userCanReadIntegrations = organisation
    ? userHasPermission(organisation.role?.permissions, 'Integrations', 'read', true)
    : false

  const userCanCreateIntegrations = organisation
    ? userHasPermission(organisation.role?.permissions, 'Integrations', 'create', true)
    : false
  const userCanReadApps = organisation
    ? userHasPermission(organisation.role?.permissions, 'Apps', 'read')
    : false

  const { data, loading } = useQuery(GetOrganisationSyncs, {
    variables: { orgId: organisation?.id },
    pollInterval: 10000,
    skip:
      !organisation ||
      (!userCanReadIntegrationCredentials && !userCanReadIntegrations && !userCanReadApps),
    fetchPolicy: 'cache-and-network',
    nextFetchPolicy: 'cache-and-network',
  })

  const apps = data?.apps ?? []

  const syncs: EnvironmentSyncType[] = data?.syncs ?? []
  const noSyncs = data?.syncs.length === 0
  const syncedApps = new Set(syncs.map((sync) => sync.environment.app.id)).size
  const detail = syncsDetail(syncs)

  const noApps = data?.apps.length === 0

  const NewSyncMenu = () => {
    const [searchQuery, setSearchQuery] = useState('')
    const query = searchQuery.trim().toLowerCase()
    const filteredApps =
      query === '' ? apps : apps.filter((app: AppType) => app?.name?.toLowerCase().includes(query))
    return (
      <Menu as="div" className="relative group">
        {({ open }) => (
          <>
            <Menu.Button as={Fragment}>
              <Button type="button" variant="primary" title="Create a new sync" icon={FaPlus}>
                New sync
              </Button>
            </Menu.Button>
            <Transition
              enter="transition duration-100 ease-out"
              enterFrom="transform scale-95 opacity-0"
              enterTo="transform scale-100 opacity-100"
              leave="transition duration-75 ease-out"
              leaveFrom="transform scale-100 opacity-100"
              leaveTo="transform scale-95 opacity-0"
              as="div"
              className="absolute z-10 right-0 origin-bottom-right mt-2"
            >
              <Menu.Items as={Fragment}>
                <div
                  className={clsx(
                    MENU_SURFACE,
                    'flex flex-col w-72 max-w-[calc(100vw_-_2rem)] divide-y divide-neutral-500/20 overflow-hidden rounded-lg focus:outline-none'
                  )}
                >
                  <div className="px-3 pt-2 pb-1 text-2xs font-medium text-neutral-500">
                    Choose the app to sync from
                  </div>
                  <div>
                    <div className="relative flex items-center px-2 w-full">
                      <div className="">
                        <FaSearch className="text-neutral-500" />
                      </div>
                      <input
                        placeholder="Search apps"
                        className="custom bg-transparent text-sm"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                      />
                      <FaTimesCircle
                        className={clsx(
                          'cursor-pointer text-neutral-500 transition-opacity ease absolute right-2',
                          searchQuery ? 'opacity-100' : 'opacity-0'
                        )}
                        role="button"
                        onClick={() => setSearchQuery('')}
                      />
                    </div>
                  </div>

                  <div className="max-h-96 overflow-y-auto py-1">
                    {filteredApps.map((app: AppType) => (
                      <Menu.Item key={app.id} as={Fragment}>
                        {({ active }) => (
                          <Link
                            href={`/${params.team}/apps/${app.id}/syncing?newSync=true`}
                            className={clsx(
                              'px-3 py-1.5 flex items-center justify-between gap-4 transition-colors',
                              active && MENU_LIT
                            )}
                          >
                            <div className="text-sm min-w-0 break-words">{app.name}</div>
                            <FaArrowRight
                              className={clsx(
                                'shrink-0 text-[10px]',
                                active ? 'text-zinc-700 dark:text-zinc-300' : 'text-neutral-400'
                              )}
                            />
                          </Link>
                        )}
                      </Menu.Item>
                    ))}
                    {filteredApps.length === 0 && searchQuery && (
                      <EmptyState
                        title={`No results for "${searchQuery}"`}
                        subtitle="Try adjusting your search term"
                        graphic={
                          <div className="text-neutral-300 dark:text-neutral-700 text-7xl text-center">
                            <MdSearchOff />
                          </div>
                        }
                      >
                        <></>
                      </EmptyState>
                    )}
                  </div>
                </div>
              </Menu.Items>
            </Transition>
          </>
        )}
      </Menu>
    )
  }

  if (loading)
    return (
      <div className="w-full flex items-center justify-center py-40">
        <Spinner size="md" />
      </div>
    )

  return (
    <div className="w-full space-y-8 md:space-y-10 text-zinc-900 dark:text-zinc-100">
      {userCanReadIntegrations ? (
        <div className="space-y-6">
          <div className="flex items-end justify-between gap-4 border-b border-neutral-500/20 pb-4">
            <div className="min-w-0">
              <h2 className="text-base font-semibold">Syncs</h2>
              <p className="text-neutral-500 text-sm">
                {syncs.length > 0
                  ? `${plural(syncs.length, 'sync')} across ${plural(syncedApps, 'app')}${detail ? ` · ${detail}` : ''}`
                  : 'View and manage secret syncs'}
              </p>
            </div>
            {!noSyncs && userCanCreateIntegrations && <NewSyncMenu />}
          </div>

          {noApps && (
            <div className="flex flex-col items-center text-center gap-4 p-16">
              <div>
                <div className="font-medium text-black dark:text-white text-sm">No Apps</div>
                <div className="text-neutral-500">
                  You don&apos;t have access to any Apps. Create a new app, or contact your
                  organisation admin for access to start syncing.
                </div>
              </div>
              <Link href={`/${params.team}/apps`}>
                <Button variant="primary">
                  <FaCubes /> Go to Apps
                </Button>
              </Link>
            </div>
          )}

          {noSyncs && !noApps ? (
            <div className="flex flex-col text-center py-4 gap-6">
              <EmptyState
                title="No syncs"
                subtitle="You don't have any syncs at the moment. Choose an App below to create a sync."
              >
                <></>
              </EmptyState>

              {apps && (
                <div>
                  <AppsView apps={apps} loading={loading} tabToLink={'syncing'} />
                </div>
              )}
            </div>
          ) : (
            <SyncList
              syncs={syncs}
              groupBy="app"
              appHref={(appId) => `/${params.team}/apps/${appId}/syncing`}
            />
          )}
        </div>
      ) : (
        <EmptyState
          title="Access restricted"
          subtitle="You don't have the permissions required to view integrations in this organisation."
          graphic={
            <div className="text-neutral-300 dark:text-neutral-700 text-7xl text-center">
              <FaBan />
            </div>
          }
        >
          <></>
        </EmptyState>
      )}
    </div>
  )
}
