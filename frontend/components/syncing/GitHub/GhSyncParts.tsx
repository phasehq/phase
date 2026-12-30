import { GitHubRepoType } from '@/apollo/graphql'
import clsx from 'clsx'

/** owner/name, as GitHub names a repo */
export const repoFullName = (repo: GitHubRepoType) => `${repo.owner}/${repo.name}`

/** The repo a sync's stored options name, if it sends to one */
export const storedRepoFullName = (stored: Record<string, any>): string | undefined =>
  stored.repo_name ? `${stored.owner}/${stored.repo_name}` : undefined

/** Whether a sync sends to one repo's secrets or to an organization's */
export const SYNC_TO = [
  { value: false, label: 'Repository' },
  { value: true, label: 'Organization' },
]

export const RepoTypeBadge = ({ repo }: { repo: GitHubRepoType }) =>
  repo.type ? (
    <span
      className={clsx(
        'shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium capitalize',
        repo.type === 'private'
          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
          : 'bg-zinc-500/15 text-zinc-700 dark:text-zinc-300'
      )}
    >
      {repo.type}
    </span>
  ) : null
