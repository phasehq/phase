import { EnvironmentSyncType } from '@/apollo/graphql'
import { ComponentType } from 'react'
import { CreateAWSParameterStoreSync } from './AWS/CreateAWSParameterStoreSync'
import { CreateAWSSecretsSync } from './AWS/CreateAWSSecretsSync'
import { CreateAzureKeyVaultSync } from './Azure/CreateAzureKeyVaultSync'
import { CreateCloudflarePagesSync } from './Cloudflare/CreateCloudflarePagesSync'
import { CreateCloudflareWorkersSync } from './Cloudflare/CreateCloudflareWorkersSync'
import { CreateCoolifySync } from './Coolify/CreateCoolifySync'
import { CreateGCPSecretManagerSync } from './GCP/CreateGCPSecretManagerSync'
import { CreateGhActionsSync } from './GitHub/CreateGhActionsSync'
import { CreateGhDependabotSync } from './GitHub/CreateGhDependabotSync'
import { CreateGitLabCISync } from './GitLab/CreateGitLabCISync'
import { CreateNetlifySync } from './Netlify/CreateNetlifySync'
import { CreateNomadSync } from './Nomad/CreateNomadSync'
import { CreateRailwaySync } from './Railway/CreateRailwaySync'
import { CreateRenderSync } from './Render/CreateRenderSync'
import { CreateSupabaseSync } from './Supabase/CreateSupabaseSync'
import { CreateVaultSync } from './Vault/CreateVaultSync'
import { CreateVercelSync } from './Vercel/CreateVercelSync'

export type SyncFormProps = {
  appId: string
  closeModal: () => void
  /** Edits this sync rather than creating one */
  sync?: EnvironmentSyncType
}

const FORMS: Record<string, ComponentType<SyncFormProps>> = {
  aws_parameter_store: CreateAWSParameterStoreSync,
  aws_secrets_manager: CreateAWSSecretsSync,
  azure_key_vault: CreateAzureKeyVaultSync,
  cloudflare_pages: CreateCloudflarePagesSync,
  cloudflare_workers: CreateCloudflareWorkersSync,
  coolify: CreateCoolifySync,
  gcp_secret_manager: CreateGCPSecretManagerSync,
  github_actions: CreateGhActionsSync,
  github_dependabot: CreateGhDependabotSync,
  gitlab_ci: CreateGitLabCISync,
  hashicorp_nomad: CreateNomadSync,
  hashicorp_vault: CreateVaultSync,
  netlify: CreateNetlifySync,
  railway: CreateRailwaySync,
  render: CreateRenderSync,
  supabase_edge_functions: CreateSupabaseSync,
  vercel: CreateVercelSync,
}

export const hasSyncForm = (service: string) => service in FORMS

/** The service's form, which both sets a sync up and edits it */
export const SyncForm = ({ service, ...props }: SyncFormProps & { service: string }) => {
  const Form = FORMS[service]
  return Form ? <Form {...props} /> : null
}
