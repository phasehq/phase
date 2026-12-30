import { EnvironmentType, ProviderCredentialsType } from '@/apollo/graphql'
import { organisationContext } from '@/contexts/organisationContext'
import { GetApps } from '@/graphql/queries/getApps.gql'
import { userHasPermission } from '@/utils/access/permissions'
import { appSecretsUrl } from '@/utils/appLinks'
import { plural } from '@/utils/copy'
import { useQuery } from '@apollo/client'
import Link from 'next/link'
import { Fragment, ReactNode, useContext } from 'react'
import { FaArrowRight, FaKey } from 'react-icons/fa'
import { FaBan } from 'react-icons/fa6'
import { AppsView } from '../apps/AppsView'
import { Button } from '../common/Button'
import { EmptyState } from '../common/EmptyState'
import {
  ListGroup,
  ListRowEnv,
  ListRowFolder,
  ListRowNoCredentials,
  ListRows,
} from '../common/GroupedList'
import Spinner from '../common/Spinner'

type OrgSecret = {
  id: string
  name?: string | null
  path: string
  environment: EnvironmentType
  authentication?: Pick<ProviderCredentialsType, 'id' | 'name'> | null
}

type AppGroup<T> = { app: { id: string; name: string }; secrets: T[] }

/** By app, in alphabetical order, each app's in the order of its environments and then by name */
export const groupByApp = <T extends OrgSecret>(secrets: T[]): AppGroup<T>[] => {
  const groups = new Map<string, AppGroup<T>>()
  for (const secret of secrets) {
    const { app } = secret.environment
    const group: AppGroup<T> = groups.get(app.id) ?? { app, secrets: [] }
    group.secrets.push(secret)
    groups.set(app.id, group)
  }
  for (const group of groups.values())
    group.secrets.sort(
      (a, b) =>
        (a.environment.index ?? 0) - (b.environment.index ?? 0) ||
        (a.name ?? '').localeCompare(b.name ?? '') ||
        a.id.localeCompare(b.id)
    )
  return Array.from(groups.values()).sort(
    (a, b) => a.app.name.localeCompare(b.app.name) || a.app.id.localeCompare(b.app.id)
  )
}

/** Where a secret is, and the credentials it uses, under its name */
export const OrgSecretMeta = ({ secret }: { secret: OrgSecret }) => (
  <>
    <ListRowEnv environment={secret.environment} />
    <ListRowFolder path={secret.path || '/'} />
    {secret.authentication ? (
      <span className="flex min-w-0 items-center gap-1" title="Credentials">
        <FaKey aria-hidden className="shrink-0 text-[9px]" />
        <span className="truncate">{secret.authentication.name}</span>
      </span>
    ) : (
      <ListRowNoCredentials />
    )}
  </>
)

/** Where a secret is, atop the dialog that its row opens, with a link there */
export const OrgSecretLocation = ({ secret }: { secret: OrgSecret }) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const { environment } = secret
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg bg-zinc-200/60 px-3 py-2 ring-1 ring-inset ring-neutral-500/20 dark:bg-zinc-800/60">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-900 dark:text-zinc-100">
        <span className="truncate font-medium">{environment.app.name}</span>
        <ListRowEnv environment={environment} />
        <span className="text-2xs text-neutral-500">
          <ListRowFolder path={secret.path || '/'} />
        </span>
      </div>
      <Link
        href={appSecretsUrl(organisation?.name ?? '', environment.app.id, {
          envId: environment.id,
          path: secret.path,
          secretId: secret.id,
        })}
      >
        <Button variant="secondary" icon={FaArrowRight} iconPosition="right" tabIndex={-1}>
          View in app
        </Button>
      </Link>
    </div>
  )
}

/** An integrations tab that lists one kind of secret across the organisation */
export const OrgSecrets = <T extends OrgSecret>(props: {
  title: string
  description: string
  /** One of them, e.g. "dynamic secret" */
  noun: string
  canRead: boolean
  /** Undefined until loaded */
  secrets: T[] | undefined
  loading: boolean
  /** What needs saying about a set of them, e.g. "1 failed" */
  detailOf?: (secrets: T[]) => string
  graphic: ReactNode
  renderRow: (secret: T) => ReactNode
}) => {
  const { title, description, noun, canRead, secrets, loading, detailOf, graphic, renderRow } =
    props
  const { activeOrganisation: organisation } = useContext(organisationContext)
  // Also while a list known to be empty is read again
  const isEmpty = secrets ? secrets.length === 0 : !loading

  // Somewhere to go and make the first one
  const { data: appsData, loading: loadingApps } = useQuery(GetApps, {
    variables: { organisationId: organisation?.id },
    skip:
      !organisation ||
      !canRead ||
      !isEmpty ||
      !userHasPermission(organisation.role?.permissions, 'Apps', 'read'),
    fetchPolicy: 'cache-and-network',
  })

  if (organisation && !canRead)
    return (
      <EmptyState
        title="Access restricted"
        subtitle={`You don't have the permissions required to view ${noun}s in this organisation.`}
        graphic={
          <div className="text-neutral-300 dark:text-neutral-700 text-7xl text-center">
            <FaBan />
          </div>
        }
      >
        <></>
      </EmptyState>
    )

  if (!organisation || (loading && !secrets))
    return (
      <div className="w-full flex items-center justify-center py-40">
        <Spinner size="md" />
      </div>
    )

  const all = secrets ?? []
  const groups = groupByApp(all)
  const summary = (some: T[], extra?: string) =>
    [`${plural(some.length, noun)}${extra ?? ''}`, detailOf?.(some)].filter(Boolean).join(' · ')

  return (
    <div className="w-full space-y-6 text-zinc-900 dark:text-zinc-100">
      <div className="border-b border-neutral-500/20 pb-4">
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="text-neutral-500 text-sm">
          {isEmpty ? description : summary(all, ` across ${plural(groups.length, 'app')}`)}
        </p>
      </div>

      {isEmpty ? (
        <div className="space-y-6">
          <EmptyState
            title={`No ${noun}s`}
            subtitle={`There are no ${noun}s in this organisation. Choose an app below to add one to its secrets.`}
            graphic={
              <div className="text-neutral-300 dark:text-neutral-700 text-7xl">{graphic}</div>
            }
          >
            <></>
          </EmptyState>
          {appsData?.apps && <AppsView apps={appsData.apps} loading={loadingApps} />}
        </div>
      ) : (
        <div className="space-y-4">
          {groups.map(({ app, secrets: appSecrets }) => (
            <ListGroup
              key={app.id}
              label={app.name}
              detail={summary(appSecrets)}
              link={{
                label: 'App secrets',
                href: appSecretsUrl(organisation.name, app.id),
              }}
            >
              <ListRows>
                {appSecrets.map((secret) => (
                  <Fragment key={secret.id}>{renderRow(secret)}</Fragment>
                ))}
              </ListRows>
            </ListGroup>
          ))}
        </div>
      )}
    </div>
  )
}
