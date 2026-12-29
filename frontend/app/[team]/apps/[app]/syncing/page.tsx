'use client'

import GetAppSyncStatus from '@/graphql/queries/syncing/getAppSyncStatus.gql'
import { useQuery } from '@apollo/client'
import { EnvironmentSyncType } from '@/apollo/graphql'
import { useRef, use } from 'react'
import { SyncList } from '@/components/syncing/SyncList'
import { SyncOptions, SyncOptionsHandle } from '@/components/syncing/SyncOptions'
import { syncsDetail } from '@/components/syncing/EnvSyncsMenu'
import { useSearchParams } from 'next/navigation'
import { useAppPermissions } from '@/hooks/useAppPermissions'
import { EnableSSEDialog } from '@/components/apps/EnableSSEDialog'
import { EmptyState } from '@/components/common/EmptyState'
import { Button } from '@/components/common/Button'
import { FaBan, FaPlus, FaProjectDiagram, FaTimesCircle } from 'react-icons/fa'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export default function Syncing(props: { params: Promise<{ team: string; app: string }> }) {
  const params = use(props.params)

  const searchParams = useSearchParams()
  const openCreateSyncPanel = Boolean(searchParams?.get('newSync'))
  const linkedSyncId = searchParams?.get('sync')
  const linkedTab = searchParams?.get('tab') === 'settings' ? 'settings' : 'history'

  const { hasPermission } = useAppPermissions(params.app)

  const userCanReadIntegrations = hasPermission('Integrations', 'read', true)
  const userCanCreateSyncs = hasPermission('Integrations', 'create', true)

  const optionsRef = useRef<SyncOptionsHandle>(null)

  const { data } = useQuery(GetAppSyncStatus, {
    variables: { appId: params.app },
    pollInterval: 10000,
    skip: !userCanReadIntegrations,
  })

  if (!userCanReadIntegrations)
    return (
      <EmptyState
        title="Access restricted"
        subtitle="You don't have the permissions required to view Integrations."
        graphic={
          <div className="text-neutral-300 dark:text-neutral-700 text-7xl text-center">
            <FaBan />
          </div>
        }
      >
        <></>
      </EmptyState>
    )

  if (!data) return null

  const syncs: EnvironmentSyncType[] = data.syncs ?? []
  const sseEnabled = data.sseEnabled === true
  const detail = syncsDetail(syncs)

  return (
    <div className="w-full max-w-screen-xl space-y-6 px-3 pb-8 pt-3 text-zinc-900 dark:text-zinc-100 sm:px-4 sm:pt-4 lg:px-6 lg:pt-6">
      <div className="flex items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Syncs</h2>
          <p className="text-sm text-neutral-500">
            {syncs.length > 0
              ? `${plural(syncs.length, 'sync')}${detail ? ` · ${detail}` : ''}`
              : "Send this app's secrets to the services that use them."}
          </p>
        </div>
        {sseEnabled && userCanCreateSyncs && syncs.length > 0 && (
          <Button variant="primary" icon={FaPlus} onClick={() => optionsRef.current?.openModal()}>
            New sync
          </Button>
        )}
      </div>

      {!sseEnabled && (
        <div className="flex flex-col items-center gap-4 rounded-lg bg-zinc-100 px-4 py-8 text-center ring-1 ring-inset ring-neutral-500/30 dark:bg-zinc-800">
          <div className="max-w-lg space-y-1">
            <div className="text-sm font-semibold">Enable secret syncing</div>
            <p className="text-sm text-neutral-500">
              Server-side encryption (SSE) is not yet enabled for this app. SSE is required to
              allow automatic syncing of secrets.
            </p>
          </div>
          <EnableSSEDialog appId={params.app} />
        </div>
      )}

      {userCanCreateSyncs && (
        <div
          className={!sseEnabled ? 'cursor-not-allowed' : undefined}
          title={!sseEnabled ? 'Enable SSE above to start creating syncs' : undefined}
        >
          <SyncOptions
            ref={optionsRef}
            appId={params.app}
            showServices={syncs.length === 0}
            openOnLoad={openCreateSyncPanel && sseEnabled}
            disabled={!sseEnabled}
          />
        </div>
      )}

      {syncs.length > 0 && (
        <SyncList syncs={syncs} linkedSyncId={linkedSyncId} linkedTab={linkedTab} />
      )}

      {sseEnabled && !userCanCreateSyncs && syncs.length === 0 && (
        <EmptyState
          title="No syncs"
          subtitle="This app doesn't have any syncs yet."
          graphic={
            <div className="text-neutral-300 dark:text-neutral-700 text-7xl text-center">
              <FaProjectDiagram />
            </div>
          }
        >
          <div className="space-y-2 p-4 ring-1 ring-inset ring-neutral-500/40 bg-zinc-100 dark:bg-zinc-800 rounded-md">
            <div className="font-medium text-zinc-900 dark:text-zinc-100">
              Creating a sync requires this permission:
            </div>
            <div className="flex items-center gap-2 text-sm">
              <FaTimesCircle className="text-red-500" />
              <code className="text-zinc-900 dark:text-zinc-100 font-medium">
                Integrations:create
              </code>
            </div>
          </div>
        </EmptyState>
      )}
    </div>
  )
}
