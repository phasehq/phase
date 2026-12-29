import { EnvironmentSyncType } from '@/apollo/graphql'
import { vaultSecretsPath } from '@/utils/syncing/vault'
import { ReactNode } from 'react'
import { FaEyeSlash, FaLock } from 'react-icons/fa'
import { GITLAB_ALL_ENVIRONMENTS_SCOPE } from '@/utils/syncing/gitlab'
import { netlifyContextLabel } from '@/utils/syncing/netlify'

type Destination = {
  name: string
  /** Shown in brackets after the name */
  detail?: string
  marks?: ReactNode
  /** Ids and the like, on a line of their own when asked for */
  metadata?: string
}

const describe = (service: string, options: Record<string, any>): Destination => {
  switch (service) {
    case 'cloudflare_pages':
      return { name: options.project_name, detail: options.environment }
    case 'cloudflare_workers':
      return { name: options.worker_name }
    case 'aws_secrets_manager':
      return { name: options.secret_name, metadata: options.region }
    case 'aws_parameter_store':
      return {
        name: options.parameter_path,
        metadata: [options.region, options.kms_key_id].filter(Boolean).join(' · '),
      }
    case 'github_actions':
    case 'github_dependabot':
      return options.org_sync
        ? {
            name: options.org,
            detail: options.visibility === 'private' ? 'private repos' : 'all repos',
          }
        : { name: `${options.owner}/${options.repo_name}`, detail: options.environment_name }
    case 'hashicorp_vault':
      return { name: vaultSecretsPath(String(options.engine ?? ''), String(options.path ?? '')) }
    case 'hashicorp_nomad':
      return { name: `${options.path}@${options.namespace || 'default'}` }
    case 'gitlab_ci':
      return {
        name: options.resource_path,
        detail:
          options.environment_scope && options.environment_scope !== GITLAB_ALL_ENVIRONMENTS_SCOPE
            ? options.environment_scope
            : undefined,
        marks: (
          <>
            {options.masked && <FaEyeSlash title="Masked" />}
            {options.protected && <FaLock title="Protected" />}
          </>
        ),
      }
    case 'railway':
      return {
        name: [options.project?.name, options.service?.name].filter(Boolean).join(' / '),
        detail: options.environment?.name,
      }
    case 'vercel':
      return {
        name: [options.team?.name, options.project?.name].filter(Boolean).join(' / '),
        detail: options.environment,
        marks: (
          <>
            {options.secret_type === 'encrypted' && <FaLock title="Encrypted" />}
            {options.secret_type === 'sensitive' && <FaEyeSlash title="Sensitive" />}
          </>
        ),
      }
    case 'netlify':
      return {
        name: options.site?.name,
        detail: netlifyContextLabel(options.context, options.branch),
        marks: options.secret ? <FaEyeSlash title="Secret values" /> : undefined,
        metadata: options.account?.name,
      }
    case 'render':
      return { name: options.resource_name }
    case 'supabase_edge_functions':
      return { name: options.project_name, metadata: options.project_ref }
    case 'coolify':
      return {
        name: options.application_name,
        marks: options.sync_preview ? <span className="text-2xs">+ preview</span> : undefined,
        metadata: options.application_uuid,
      }
    case 'azure_key_vault':
      return {
        name: String(options.vault_uri ?? '')
          .replace('https://', '')
          .replace(/\.vault\..+$/, ''),
        detail: options.sync_mode === 'blob' ? options.secret_name : 'individual',
        metadata: options.vault_uri,
      }
    case 'gcp_secret_manager':
      return {
        name: options.project_id,
        detail:
          options.sync_mode === 'blob'
            ? options.secret_name
            : options.prefix
              ? `${options.prefix}*`
              : 'one secret per key',
        metadata: [options.location, options.kms_key_name].filter(Boolean).join(' · '),
      }
    default:
      return { name: service }
  }
}

/** Where a sync sends its secrets, in parts */
export const syncDestination = (sync: EnvironmentSyncType) =>
  describe(sync.serviceInfo?.id ?? '', JSON.parse(sync.options || '{}'))

/** Where a sync sends its secrets, e.g. "acme/web (production)" */
export const ServiceInfo = (props: { sync: EnvironmentSyncType; showMetadata?: boolean }) => {
  const { sync, showMetadata } = props
  const { name, detail, marks, metadata } = syncDestination(sync)

  return (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5">
      <span className="truncate">{name}</span>
      {detail && <span className="shrink-0">({detail})</span>}
      {marks && <span className="flex shrink-0 items-center gap-1.5">{marks}</span>}
      {showMetadata && metadata && (
        <code className="basis-full truncate font-mono text-2xs text-neutral-500">{metadata}</code>
      )}
    </span>
  )
}
