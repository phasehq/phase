import { EnvironmentType, ProviderCredentialsType } from '@/apollo/graphql'
import { organisationContext } from '@/contexts/organisationContext'
import { GetApps } from '@/graphql/queries/getApps.gql'
import { userHasPermission } from '@/utils/access/permissions'
import { appSecretsUrl } from '@/utils/appLinks'
import { plural } from '@/utils/copy'
import { envColor } from '@/utils/environment'
import { useQuery } from '@apollo/client'
import Link from 'next/link'
import { Fragment, ReactNode, useContext } from 'react'
import { FaExclamationTriangle, FaExternalLinkAlt, FaFolder, FaKey } from 'react-icons/fa'
import { FaBan } from 'react-icons/fa6'
import { AppsView } from '../apps/AppsView'
import { EmptyState } from '../common/EmptyState'
import { ListGroup, ListSubgroup } from '../common/GroupedList'
import Spinner from '../common/Spinner'

type OrgSecret = {
  id: string
  path: string
  environment: EnvironmentType
  authentication?: Pick<ProviderCredentialsType, 'id' | 'name'> | null
}

type AppGroup<T> = {
  app: { id: string; name: string }
  environments: { environment: EnvironmentType; secrets: T[] }[]
}

/** By app, in alphabetical order, then by environment, in the app's order */
export const groupByAppAndEnv = <T extends OrgSecret>(secrets: T[]): AppGroup<T>[] => {
  const apps = new Map<string, AppGroup<T>>()
  for (const secret of secrets) {
    const { environment } = secret
    const { app } = environment
    const group: AppGroup<T> = apps.get(app.id) ?? { app, environments: [] }
    const env = group.environments.find((e) => e.environment.id === environment.id)
    if (env) env.secrets.push(secret)
    else group.environments.push({ environment, secrets: [secret] })
    apps.set(app.id, group)
  }
  for (const { environments } of apps.values())
    environments.sort((a, b) => (a.environment.index ?? 0) - (b.environment.index ?? 0))
  return Array.from(apps.values()).sort((a, b) => a.app.name.localeCompare(b.app.name))
}

/** Where a secret is, and the credentials it uses, under its name */
export const OrgSecretMeta = ({ secret }: { secret: OrgSecret }) => (
  <>
    <span className="flex shrink-0 items-center gap-1 font-mono" title="Folder">
      <FaFolder aria-hidden className="text-[9px]" />
      {secret.path || '/'}
    </span>
    {secret.authentication ? (
      <span className="flex min-w-0 items-center gap-1" title="Credentials">
        <FaKey aria-hidden className="shrink-0 text-[9px]" />
        <span className="truncate">{secret.authentication.name}</span>
      </span>
    ) : (
      <span className="flex shrink-0 items-center gap-1 text-amber-600 dark:text-amber-500">
        <FaExclamationTriangle aria-hidden className="text-[9px]" />
        No credentials
      </span>
    )}
  </>
)

/** To the secret in its app, from the end of its row */
export const ViewInAppLink = ({
  secret,
  secretId,
}: {
  secret: OrgSecret
  /** Brings this secret into view there */
  secretId?: string
}) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  return (
    <Link
      href={appSecretsUrl(organisation?.name ?? '', secret.environment.app.id, {
        envId: secret.environment.id,
        path: secret.path,
        secretId,
      })}
      title="View in app"
      aria-label="View in app"
      className="flex shrink-0 items-center border-l border-neutral-500/15 px-4 text-[11px] text-neutral-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900 focus:outline-none focus-visible:bg-zinc-200/70 dark:hover:bg-zinc-700/50 dark:hover:text-zinc-100 dark:focus-visible:bg-zinc-700/50"
    >
      <FaExternalLinkAlt aria-hidden />
    </Link>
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
  const isEmpty = !loading && !secrets?.length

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
  const groups = groupByAppAndEnv(all)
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
          {groups.map(({ app, environments }) => (
            <ListGroup
              key={app.id}
              label={app.name}
              detail={summary(environments.flatMap((env) => env.secrets))}
              link={{
                label: 'App secrets',
                href: appSecretsUrl(organisation.name, app.id),
              }}
            >
              {environments.map(({ environment, secrets: envSecrets }) => (
                <ListSubgroup
                  key={environment.id}
                  label={environment.name}
                  color={envColor(environment)}
                >
                  {envSecrets.map((secret) => (
                    <Fragment key={secret.id}>{renderRow(secret)}</Fragment>
                  ))}
                </ListSubgroup>
              ))}
            </ListGroup>
          ))}
        </div>
      )}
    </div>
  )
}
