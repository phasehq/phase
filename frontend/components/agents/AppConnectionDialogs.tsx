'use client'

import { FormEvent, ReactNode, useContext, useEffect, useId, useRef, useState } from 'react'
import { type ApolloError, useApolloClient, useMutation, useQuery } from '@apollo/client'
import { FaCheck, FaEdit, FaPlus } from 'react-icons/fa'
import { toast } from 'react-toastify'
import GenericDialog from '@/components/common/GenericDialog'
import { Alert } from '@/components/common/Alert'
import { Button } from '@/components/common/Button'
import { Input } from '@/components/common/Input'
import { AgentSelect } from '@/components/agents/AgentSelect'
import { EnvironmentChecklist, environmentsProblem } from '@/components/agents/EnvironmentChecklist'
import { PhaseAppMark } from '@/components/agents/AgentBrandIcons'
import { organisationContext } from '@/contexts/organisationContext'
import { GetApps } from '@/graphql/queries/getApps.gql'
import { GetAgentMesh } from '@/graphql/queries/agents/getAgentMesh.gql'
import type { GetAgentMeshQuery } from '@/apollo/graphql'
import {
  CreateAgentAppConnectionOp,
  UpdateAgentAppConnectionOp,
} from '@/graphql/mutations/agents/manageAgentAssets.gql'
import { HTTP_LIMITS } from '@/utils/agents/httpDefinition'
import {
  defaultAppConnectionName,
  endToEndApp,
  serverReadsLineFor,
  type AppRef,
  type EnvironmentRef,
  TOKEN_HOLDERS_LINE,
} from '@/utils/agents/appAccess'
import { useAgentEnvironmentKeys } from '@/hooks/useAgentKeys'

const REFETCH = ['GetAgentAssets', 'GetAgentDetail', 'GetAgentMesh']

type AppChoice = AppRef & { environments: EnvironmentRef[] }

const readApps = (value: unknown): AppChoice[] =>
  Array.isArray(value)
    ? value.flatMap((app): AppChoice[] =>
        app && typeof app.id === 'string'
          ? [
              {
                id: app.id,
                name: app.name,
                environments: (app.environments || []).filter(Boolean),
              },
            ]
          : []
      )
    : []

/** The app Connection form inside "Create Connection", once App secrets is chosen. */
export function CreateAppConnectionForm({
  organisationId,
  serviceSelect,
  onCreated,
}: {
  organisationId: string
  serviceSelect: ReactNode
  onCreated: () => void
}) {
  const id = useId()
  const [appId, setAppId] = useState('')
  const [environmentIds, setEnvironmentIds] = useState<string[]>([])
  // The environment message waits until the person has chosen or tried to create.
  const [environmentsTouched, setEnvironmentsTouched] = useState(false)
  const [name, setName] = useState('')
  // The name follows the app until the member types their own.
  const [nameTouched, setNameTouched] = useState(false)
  const [failure, setFailure] = useState('')
  const { data, loading: appsLoading } = useQuery(GetApps, {
    variables: { organisationId },
    skip: !organisationId,
    fetchPolicy: 'cache-and-network',
  })
  const [create, { loading }] = useMutation(CreateAgentAppConnectionOp)
  const apps = readApps(data?.apps)
  const app = apps.find((candidate) => candidate.id === appId)
  const problem = !app
    ? 'Choose an app.'
    : environmentsProblem(environmentIds) || (!name.trim() ? 'Enter a name.' : '')

  const chooseApp = (next: string) => {
    const chosen = apps.find((candidate) => candidate.id === next)
    setAppId(next)
    // None to start with: the member chooses what the Agent can reach.
    setEnvironmentIds([])
    setEnvironmentsTouched(false)
    if (chosen && !nameTouched) setName(defaultAppConnectionName(chosen.name))
    setFailure('')
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setFailure('')
    setEnvironmentsTouched(true)
    if (problem || !app) return
    try {
      await create({
        variables: { organisationId, name: name.trim(), appId: app.id, environmentIds },
        refetchQueries: REFETCH,
        awaitRefetchQueries: true,
      })
      toast.success('Connection created')
      onCreated()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Could not create the Connection')
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      {serviceSelect}
      <div className="space-y-2">
        <label htmlFor={`${id}-app`} className="block text-xs text-neutral-500">
          App
        </label>
        <AgentSelect
          id={`${id}-app`}
          value={appId}
          onChange={chooseApp}
          placeholder={appsLoading && !data ? 'Loading apps' : 'Select an app'}
          options={apps.map((candidate) => ({ value: candidate.id, label: candidate.name }))}
          required
        />
        {!appsLoading && data && apps.length === 0 && (
          <p className="text-xs text-neutral-500">You do not have access to any apps.</p>
        )}
      </div>
      {app && (
        <EnvironmentChecklist
          id={`${id}-environments`}
          label="Environments"
          environments={app.environments}
          selected={environmentIds}
          onChange={(next) => {
            setEnvironmentIds(next)
            setEnvironmentsTouched(true)
          }}
        />
      )}
      <Input
        id={`${id}-name`}
        label="Connection name"
        value={name}
        setValue={(next) => {
          setName(next)
          setNameTouched(true)
        }}
        maxLength={HTTP_LIMITS.connectionName}
        required
      />
      <p className="text-xs text-neutral-500">
        Workflows granted this Connection can read these environments&apos; secrets. Writes ask for
        a Change Request until you change the access rules. {TOKEN_HOLDERS_LINE}
      </p>
      {app && environmentsTouched && environmentsProblem(environmentIds) && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {environmentsProblem(environmentIds)}
        </p>
      )}
      {failure && (
        <div role="alert">
          <Alert variant="danger" icon size="sm">
            <span className="text-xs">{failure}</span>
          </Alert>
        </div>
      )}
      <div className="flex justify-end">
        <Button
          type="submit"
          icon={FaPlus}
          isLoading={loading}
          disabled={!!problem}
          title={problem || undefined}
        >
          Create Connection
        </Button>
      </div>
    </form>
  )
}

export type AppConnection = {
  id: string
  name: string
  app?: AppRef | null
  environments?: EnvironmentRef[] | null
}

/** "Edit" on an app Connection: its name and the environments it covers. */
export function EditAppConnectionDialog({ connection }: { connection: AppConnection }) {
  const id = useId()
  const dialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  const client = useApolloClient()
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const current = () => (connection.environments ?? []).map((environment) => environment.id)
  const [name, setName] = useState(connection.name)
  const [environmentIds, setEnvironmentIds] = useState<string[]>(current)
  // What the dialog opened with: a refetch meanwhile is not the member's edit.
  const [opening, setOpening] = useState({ name: connection.name, environmentIds: current() })
  const [failure, setFailure] = useState('')
  const [refused, setRefused] = useState(false)
  // The Apps are read once the dialog has been opened, not for every row on the page.
  const [opened, setOpened] = useState(false)
  // The dialog shows a refusal itself
  const [save, { loading }] = useMutation(UpdateAgentAppConnectionOp, {
    context: { suppressGlobalErrorToast: true },
  })
  const { wrapConnectionEnvironmentKeys, wrapping } = useAgentEnvironmentKeys()
  const endToEnd = endToEndApp(connection.app)
  const { data: mesh } = useQuery<GetAgentMeshQuery>(GetAgentMesh, {
    variables: { organisationId: organisation?.id },
    skip: !opened || !organisation?.id || !endToEnd,
    fetchPolicy: 'cache-and-network',
  })
  const serverKeyed = new Map<string, string>()
  for (const workflow of mesh?.agentWorkflows ?? [])
    if (
      workflow?.agent.serverSideKeyManagementEnabled &&
      workflow.grants.some((grant) => grant.connection.id === connection.id)
    )
      serverKeyed.set(workflow.agent.id, workflow.agent.name)
  // Every environment of the app, not only the ones covered now.
  const { data } = useQuery(GetApps, {
    variables: { organisationId: organisation?.id, appId: connection.app?.id },
    skip: !opened || !organisation?.id || !connection.app?.id,
  })
  const appEnvironments: EnvironmentRef[] =
    readApps(data?.apps).find((app) => app.id === connection.app?.id)?.environments ??
    connection.environments ??
    []
  const sameEnvironments =
    environmentIds.length === opening.environmentIds.length &&
    environmentIds.every((environmentId) => opening.environmentIds.includes(environmentId))
  const added = environmentIds.filter(
    (environmentId) => !opening.environmentIds.includes(environmentId)
  )
  const nameChanged = name.trim() !== opening.name
  const changed = nameChanged || !sameEnvironments
  const problem = !name.trim() ? 'Enter a name.' : environmentsProblem(environmentIds)

  // After a refused save, the environments start again from the ones stored now.
  useEffect(() => {
    if (!refused) return
    const stored = current()
    if (
      stored.length === opening.environmentIds.length &&
      stored.every((environmentId) => opening.environmentIds.includes(environmentId))
    )
      return
    setEnvironmentIds(stored)
    setOpening((was) => ({ ...was, environmentIds: stored }))
    setRefused(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refused, connection.environments])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setFailure('')
    if (problem || !changed) return
    try {
      const agentEnvironmentKeys =
        added.length && organisation && connection.app && endToEndApp(connection.app)
          ? await wrapConnectionEnvironmentKeys(
              organisation.id,
              connection.id,
              connection.app.id,
              added
            )
          : []
      await save({
        variables: {
          connectionId: connection.id,
          ...(nameChanged ? { name: name.trim() } : {}),
          ...(!sameEnvironments
            ? { environmentIds, expectedEnvironmentIds: opening.environmentIds }
            : {}),
          ...(agentEnvironmentKeys.length ? { agentEnvironmentKeys } : {}),
        },
        refetchQueries: REFETCH,
        awaitRefetchQueries: true,
      })
      toast.success('Connection updated')
      dialogRef.current?.closeModal()
    } catch (error) {
      const keysMissing = (error as ApolloError)?.graphQLErrors?.some(
        (refusal) => refusal.extensions?.code === 'environment_keys_required'
      )
      setFailure(
        keysMissing
          ? 'An Agent you are not assigned to uses this Connection, so an Owner or Admin has to add this environment.'
          : error instanceof Error
            ? error.message
            : 'Could not save the Connection'
      )
      if (!sameEnvironments) {
        setRefused(true)
        client.refetchQueries({ include: REFETCH }).catch(() => undefined)
      }
    }
  }

  return (
    <GenericDialog
      ref={dialogRef}
      title={`Edit ${connection.name}`}
      dialogTitle={
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-neutral-500/10">
            <PhaseAppMark aria-hidden="true" className="text-zinc-900 dark:text-zinc-100" />
          </span>
          <h3 className="truncate text-sm font-medium leading-6 text-zinc-800 dark:text-zinc-200">
            Edit App secrets Connection
          </h3>
        </div>
      }
      size="md"
      buttonVariant="ghost"
      buttonContent="Edit"
      buttonProps={{ icon: FaEdit }}
      onOpen={() => {
        setOpened(true)
        setName(connection.name)
        setEnvironmentIds(current())
        setOpening({ name: connection.name, environmentIds: current() })
        setFailure('')
        setRefused(false)
      }}
    >
      <form onSubmit={submit} className="space-y-4 pt-4">
        <Input
          id={`${id}-name`}
          label="Connection name"
          value={name}
          setValue={setName}
          maxLength={HTTP_LIMITS.connectionName}
          required
        />
        <p className="truncate text-xs text-neutral-500">
          App{' '}
          <span className="font-medium text-zinc-800 dark:text-zinc-200">
            {connection.app?.name}
          </span>
        </p>
        <EnvironmentChecklist
          id={`${id}-environments`}
          label="Environments"
          environments={appEnvironments}
          selected={environmentIds}
          onChange={setEnvironmentIds}
        />
        <p className="text-xs text-neutral-500">
          Workflows granted this Connection reach only these environments, from their next call.
        </p>
        {endToEnd && added.length > 0 && serverKeyed.size > 0 && (
          <p className="text-xs text-neutral-500">
            {serverReadsLineFor(Array.from(serverKeyed.values()))}
          </p>
        )}
        {environmentsProblem(environmentIds) && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {environmentsProblem(environmentIds)}
          </p>
        )}
        {failure && (
          <div role="alert">
            <Alert variant="danger" icon size="sm">
              <span className="text-xs">{failure}</span>
            </Alert>
          </div>
        )}
        <div className="flex justify-end">
          <Button
            type="submit"
            icon={FaCheck}
            isLoading={loading || wrapping}
            disabled={!changed || !!problem}
            title={problem || (changed ? undefined : 'Nothing has changed.')}
          >
            Save Connection
          </Button>
        </div>
      </form>
    </GenericDialog>
  )
}
