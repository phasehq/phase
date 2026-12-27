export type NetlifyContext = {
  id: string
  name: string
  description: string
}

// Mirrors SYNC_CONTEXTS and SECRET_CONTEXTS in api/utils/syncing/netlify/main.py.
export const NETLIFY_CONTEXTS: NetlifyContext[] = [
  { id: 'production', name: 'Production', description: 'Deploys of the production branch.' },
  { id: 'deploy-preview', name: 'Deploy Previews', description: 'Deploys of pull requests.' },
  { id: 'branch-deploy', name: 'Branch deploys', description: 'Deploys of other branches.' },
  { id: 'branch', name: 'A branch', description: 'Deploys of one branch, such as staging.' },
  {
    id: 'dev-server',
    name: 'Preview Server & Agent Runners',
    description: "Netlify's Preview Server and agent runs.",
  },
  { id: 'dev', name: 'Local development', description: 'netlify dev on your machine.' },
  { id: 'all', name: 'All deploy contexts', description: 'One value for every context.' },
]

const NETLIFY_SECRET_CONTEXTS = [
  'production',
  'deploy-preview',
  'branch-deploy',
  'dev-server',
  'branch',
]

export const netlifySecretAllowed = (context: string) => NETLIFY_SECRET_CONTEXTS.includes(context)

// Git branch names; Netlify allows one trailing * to match a prefix.
export const NETLIFY_BRANCH_REGEX = /^[^\s~^:?*[\\\x00-\x1f\x7f]{1,254}\*?$/

export const netlifyContextLabel = (context: string, branch?: string | null) =>
  context === 'branch'
    ? `${branch} branch`
    : NETLIFY_CONTEXTS.find((option) => option.id === context)?.name ?? context

export const netlifyContextPhrase = (context: string, branch?: string | null) => {
  if (context === 'all') return 'all-context values'
  if (context === 'branch') return `${branch || 'chosen'} branch values`
  return `${netlifyContextLabel(context)} values`
}
