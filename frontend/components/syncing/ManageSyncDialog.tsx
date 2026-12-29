import { ApiEnvironmentSyncStatusChoices, EnvironmentSyncType } from '@/apollo/graphql'
import GetAppSyncStatus from '@/graphql/queries/syncing/getAppSyncStatus.gql'
import TriggerEnvSync from '@/graphql/mutations/syncing/triggerSync.gql'
import ToggleSync from '@/graphql/mutations/syncing/toggleSync.gql'
import { useMutation } from '@apollo/client'
import { Tab, TabGroup, TabList, TabPanel, TabPanels } from '@headlessui/react'
import { forwardRef, Fragment, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { FaCircle, FaFolder, FaPause, FaPlay, FaSync } from 'react-icons/fa'
import clsx from 'clsx'
import { toast } from 'react-toastify'
import GenericDialog from '@/components/common/GenericDialog'
import { Button } from '@/components/common/Button'
import { useAppPermissions } from '@/hooks/useAppPermissions'
import { envColor } from '@/utils/environment'
import { lastRun, syncFolderLabel, SyncTab } from './EnvSyncsMenu'
import { ProviderIcon } from './ProviderIcon'
import { ServiceInfo } from './ServiceInfo'
import { SyncHistory } from './SyncHistory'
import { SyncManagement } from './SyncManagement'
import { SyncStatusIndicator } from './SyncStatusIndicator'

const HISTORY_TAB = 1

export type ManageSyncDialogHandle = { openModal: () => void; closeModal: () => void }

const TAB =
  '-mb-px border-b px-2 py-2 text-xs font-medium transition-colors focus:outline-none data-[focus]:text-emerald-600 dark:data-[focus]:text-emerald-400'

const DialogTitle = ({ sync }: { sync: EnvironmentSyncType }) => (
  <div className="flex min-w-0 items-center gap-3">
    <span className="shrink-0 text-2xl">
      <ProviderIcon providerId={sync.serviceInfo?.id ?? ''} />
    </span>
    <div className="min-w-0">
      <h3 className="text-sm font-semibold leading-5 text-zinc-900 dark:text-zinc-100">
        {sync.serviceInfo?.name}
      </h3>
      <div className="text-xs leading-5 text-neutral-500">
        <ServiceInfo sync={sync} />
      </div>
    </div>
  </div>
)

/** Where the sync sends from, how its latest run went, and running or pausing it */
const SyncStatusBar = ({ sync }: { sync: EnvironmentSyncType }) => {
  const appId = sync.environment.app.id
  const { hasPermission } = useAppPermissions(appId)
  const userCanUpdateSyncs = hasPermission('Integrations', 'update', true)
  const userCanTriggerSyncs = hasPermission('Integrations', 'create', true) || userCanUpdateSyncs

  // Busy until the sync has been read again, so a second click can't act on what it was
  const refetch = {
    refetchQueries: [{ query: GetAppSyncStatus, variables: { appId } }],
    awaitRefetchQueries: true,
  }
  const [triggerSync, { loading: triggering }] = useMutation(TriggerEnvSync)
  const [toggleSyncActive, { loading: toggling }] = useMutation(ToggleSync)

  const isSyncing =
    triggering ||
    sync.status === ApiEnvironmentSyncStatusChoices.InProgress ||
    sync.status === ApiEnvironmentSyncStatusChoices.Queued

  const handleToggle = async () => {
    await toggleSyncActive({ variables: { syncId: sync.id }, ...refetch })
    toast.success(sync.isActive ? 'Paused syncing' : 'Resumed syncing', { autoClose: 2000 })
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg bg-zinc-200/60 px-3 py-2 ring-1 ring-inset ring-neutral-500/20 dark:bg-zinc-800/60">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-900 dark:text-zinc-100">
        <span className="flex min-w-0 items-center gap-1.5 font-medium" title="Sends from">
          <FaCircle
            aria-hidden
            className="shrink-0 text-[6px]"
            style={{ color: envColor(sync.environment) }}
          />
          <span className="truncate">{sync.environment.name}</span>
        </span>
        <span
          className="flex shrink-0 items-center gap-1 font-mono text-2xs text-neutral-500"
          title="This sync sends the secrets in this folder only"
        >
          <FaFolder aria-hidden className="text-[9px]" />
          {syncFolderLabel(sync.path)}
        </span>
        {!sync.isActive ? (
          <span className="shrink-0 rounded bg-neutral-500/20 px-1.5 text-2xs leading-4 text-neutral-500">
            Paused
          </span>
        ) : null}
        <span className="flex shrink-0 items-center gap-1.5">
          {sync.status && <SyncStatusIndicator status={sync.status} showLabel />}
          <span className="text-2xs text-neutral-500">{lastRun(sync)}</span>
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {userCanUpdateSyncs && (
          <Button
            variant="secondary"
            icon={sync.isActive ? FaPause : FaPlay}
            onClick={handleToggle}
            isLoading={toggling}
            title={
              sync.isActive
                ? 'Stop running this sync on each deploy'
                : 'Run this sync on each deploy again'
            }
          >
            {sync.isActive ? 'Pause' : 'Resume'}
          </Button>
        )}
        {userCanTriggerSyncs && (
          <Button
            variant="primary"
            icon={FaSync}
            onClick={() => triggerSync({ variables: { syncId: sync.id }, ...refetch })}
            isLoading={isSyncing}
          >
            {isSyncing ? 'Syncing' : 'Sync now'}
          </Button>
        )}
      </div>
    </div>
  )
}

export const ManageSyncDialog = forwardRef<
  ManageSyncDialogHandle,
  {
    sync: EnvironmentSyncType
    /** Opens at once on this tab; on its history, with the latest run expanded */
    openAt?: SyncTab
  }
>(function ManageSyncDialog({ sync, openAt }, ref) {
  const [tabIndex, setTabIndex] = useState(openAt === 'history' ? HISTORY_TAB : 0)
  // Kept once shown while the dialog is open: a look at the history would discard unsaved settings
  const settingsSelected = tabIndex !== HISTORY_TAB
  const [settingsShown, setSettingsShown] = useState(settingsSelected)
  if (settingsSelected && !settingsShown) setSettingsShown(true)
  const dialogRef = useRef<ManageSyncDialogHandle>(null)

  const closeModal = () => dialogRef.current?.closeModal()

  useImperativeHandle(ref, () => ({
    openModal: () => dialogRef.current?.openModal(),
    closeModal,
  }))

  useEffect(() => {
    if (!openAt) return
    setTabIndex(openAt === 'history' ? HISTORY_TAB : 0)
    dialogRef.current?.openModal()
  }, [openAt])

  const tabs = [
    {
      label: 'Settings',
      keep: settingsShown,
      component: <SyncManagement sync={sync} closeModal={closeModal} />,
    },
    {
      label: 'History',
      count: sync.history.length,
      component: <SyncHistory history={sync.history} openLatest={openAt === 'history'} />,
    },
  ]

  return (
    <GenericDialog
      ref={dialogRef}
      title="Manage sync"
      dialogTitle={<DialogTitle sync={sync} />}
      size="lg"
      onClose={() => setSettingsShown(false)}
    >
      <div className="space-y-3 pt-4">
        <SyncStatusBar sync={sync} />
        <TabGroup selectedIndex={tabIndex} onChange={setTabIndex}>
          <TabList className="flex gap-2 border-b border-neutral-500/20">
            {tabs.map((tab) => (
              <Tab as={Fragment} key={tab.label}>
                {({ selected }) => (
                  <button
                    type="button"
                    className={clsx(
                      TAB,
                      selected
                        ? 'border-emerald-500 font-semibold text-zinc-900 dark:text-zinc-100'
                        : 'border-transparent text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'
                    )}
                  >
                    {tab.label}
                    {tab.count !== undefined && (
                      <span className="ml-1.5 font-normal tabular-nums text-neutral-500">
                        {tab.count}
                      </span>
                    )}
                  </button>
                )}
              </Tab>
            ))}
          </TabList>
          <TabPanels className="pt-3">
            {tabs.map((tab) => (
              <TabPanel key={tab.label} unmount={!tab.keep} className="focus:outline-none">
                {tab.component}
              </TabPanel>
            ))}
          </TabPanels>
        </TabGroup>
      </div>
    </GenericDialog>
  )
})
