import clsx from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import { FaCheckCircle, FaMinusCircle, FaPlusCircle, FaRegCircle } from 'react-icons/fa'
import { GetAgents } from '@/graphql/queries/agents/getAgents.gql'
import { useQuery } from '@apollo/client'
import { OrganisationType } from '@/apollo/graphql'
import Link from 'next/link'
import { Button } from '../common/Button'
import CopyButton from '../common/CopyButton'
import { MarkdownSource } from './MarkdownSource'
import { agentCardSurface } from '@/components/agents/AgentUI'
import { userHasPermission } from '@/utils/access/permissions'
import { getHostname, isCloudHosted } from '@/utils/appConfig'
import { phaseSetupPrompt } from '@/utils/agents/setupPrompt'

type GuideAgent = { lastSeenAt?: string | null }

/** Grey until an AI tool has run through Phase, then green. */
const SetUpIcon = (props: { done: boolean }) =>
  props.done ? (
    <FaCheckCircle className="shrink-0 text-emerald-500" aria-hidden="true" />
  ) : (
    <FaRegCircle className="shrink-0 text-neutral-500" aria-hidden="true" />
  )

/**
 * Getting started on Home: one prompt for the person's AI tool, which installs the Phase CLI,
 * signs it in as an Agent and turns Phase on for itself. The person's part is to approve the
 * sign-in in the browser. Apps, members and integrations are no longer steps here.
 */
export const GetStarted = (props: { organisation: OrganisationType }) => {
  const { organisation } = props

  // The prompt signs in as an Agent, so it is shown to those who may make an Agent token: the
  // same rule as the page that approves the sign-in.
  const permissions = organisation?.role?.permissions
  const canSetUpAgent =
    userHasPermission(permissions, 'Agents', 'read') &&
    userHasPermission(permissions, 'AgentTokens', 'create')

  // The same query as the sidebar's Agents list, so it is usually already cached.
  const { data: agentsData } = useQuery(GetAgents, {
    variables: { organisationId: organisation.id },
    skip: !canSetUpAgent,
  })
  const agents: GuideAgent[] = (agentsData?.agents ?? []).filter(Boolean)
  // An Agent is first seen when a Phase proxy running for it calls Phase.
  const phaseAiOn = agents.some((agent) => Boolean(agent.lastSeenAt))

  // A self-hosted Console names itself, so the CLI signs in to it and not to Phase Cloud.
  const prompt = useMemo(() => phaseSetupPrompt(isCloudHosted() ? '' : getHostname() || ''), [])

  // Hidden until shown again: the choice is kept in this browser.
  const [showGuide, setShowGuide] = useState(true)
  useEffect(() => {
    if (localStorage.getItem('hideGettingStartedGuide') === 'true') setShowGuide(false)
  }, [])
  const hideGuide = () => {
    localStorage.setItem('hideGettingStartedGuide', 'true')
    setShowGuide(false)
  }
  const unhideGuide = () => {
    localStorage.removeItem('hideGettingStartedGuide')
    setShowGuide(true)
  }

  if (!canSetUpAgent) {
    // A role that cannot set up an Agent is linked to the sections it can read instead.
    const userCanReadApps = userHasPermission(permissions, 'Apps', 'read')
    const userCanReadMembers = userHasPermission(permissions, 'Members', 'read')
    const userCanReadSyncs = userHasPermission(permissions, 'Integrations', 'read', true)
    if (!userCanReadApps && !userCanReadMembers && !userCanReadSyncs) return <></>
    return (
      <div className="flex flex-wrap gap-3">
        {userCanReadApps && (
          <Link href={`/${organisation.name}/apps`}>
            <Button variant="secondary">Go to Apps</Button>
          </Link>
        )}
        {userCanReadMembers && (
          <Link href={`/${organisation.name}/access/members`}>
            <Button variant="secondary">Go to Members</Button>
          </Link>
        )}
        {userCanReadSyncs && (
          <Link href={`/${organisation.name}/integrations/syncs`}>
            <Button variant="secondary">Go to Integrations</Button>
          </Link>
        )}
      </div>
    )
  }

  // A hidden guide folds into one line.
  if (!showGuide)
    return (
      <section
        aria-label="Getting started"
        className={clsx(
          agentCardSurface(),
          'flex items-center justify-between gap-4 px-4 py-2.5 text-xs'
        )}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <SetUpIcon done={phaseAiOn} />
          <h2 className="text-xs font-semibold text-black dark:text-white">Getting started</h2>
          <span className="text-neutral-500">
            <span aria-hidden="true">· </span>
            {phaseAiOn ? 'Phase is set up' : 'Not set up yet'}
          </span>
        </div>
        {/* Never squeezed: a squeezed button cuts its label off. */}
        <span className="shrink-0">
          <Button onClick={unhideGuide} variant="secondary">
            <FaPlusCircle /> Show guide
          </Button>
        </span>
      </section>
    )

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-base font-semibold text-black dark:text-white">Getting started</h1>
          <p className="text-xs text-neutral-500">
            Paste this prompt into your AI tool: Claude Code, Codex or OpenCode. It installs the
            Phase CLI, signs in and turns Phase on, so the tool can use your services without
            holding the keys.
          </p>
        </div>
        {/* Never squeezed: a squeezed button cuts its label off. */}
        <span className="shrink-0">
          <Button variant="secondary" onClick={hideGuide}>
            <FaMinusCircle /> Hide guide
          </Button>
        </span>
      </div>

      <section
        aria-label="Prompt to set up Phase"
        className={clsx(agentCardSurface(), 'max-w-4xl overflow-hidden')}
      >
        <div className="flex items-center justify-between gap-4 border-b border-neutral-500/20 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <SetUpIcon done={phaseAiOn} />
            <h2 className="truncate font-semibold text-black dark:text-white">
              Prompt for your AI tool
            </h2>
            <span className="sr-only">{phaseAiOn ? 'Done' : 'To do'}</span>
          </div>
          {/* Never squeezed: a squeezed button cuts its label off. */}
          <span className="shrink-0">
            <CopyButton value={prompt} buttonVariant="primary" title="Copy the prompt" />
          </span>
        </div>

        <div className="px-4 py-3">
          <MarkdownSource source={prompt} />
        </div>

        <p className="border-t border-neutral-500/20 px-4 py-2.5 text-xs text-neutral-500">
          {phaseAiOn ? (
            <>
              An AI tool has run through Phase.{' '}
              <Link
                href={`/${organisation.name}/agents`}
                className="text-emerald-700 hover:underline dark:text-emerald-400"
              >
                View your Agents
              </Link>
            </>
          ) : (
            <>
              You approve the sign-in in your browser, where you can also create the Agent. The
              tool&apos;s last reply should not contain the value in step 5. If it does, Phase is
              not reading that session yet.
            </>
          )}
        </p>
      </section>
    </div>
  )
}
