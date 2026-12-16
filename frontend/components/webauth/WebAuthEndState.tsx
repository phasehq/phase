'use client'

import { ReactNode } from 'react'
import { FaCheckCircle, FaExclamationTriangle, FaRedo, FaTimesCircle } from 'react-icons/fa'
import { Button } from '@/components/common/Button'
import { OrganisationHomeLink } from '@/components/webauth/OrganisationHomeLink'
import { WebAuthTokenKind } from '@/utils/webAuthV2'

const PhaseAuth = () => <code className="font-mono font-bold">phase auth</code>

type EndState = 'invalid' | 'expired' | 'denied' | 'complete' | 'failed'

const END_STATES: Record<EndState, { title: string; line: ReactNode; tone: 'amber' | 'neutral' }> =
  {
    invalid: {
      title: 'This link is not valid',
      line: (
        <>
          Check that you opened the whole link, or run <PhaseAuth /> again.
        </>
      ),
      tone: 'amber',
    },
    expired: {
      title: 'This login request has expired',
      line: (
        <>
          Run <PhaseAuth /> again.
        </>
      ),
      tone: 'amber',
    },
    denied: {
      title: 'This login request was denied',
      line: (
        <>
          To log in, run <PhaseAuth /> again.
        </>
      ),
      tone: 'neutral',
    },
    complete: {
      title: 'This login request was approved',
      line: (
        <>
          It cannot be used again. To log in once more, run <PhaseAuth />.
        </>
      ),
      tone: 'neutral',
    },
    failed: {
      title: 'This login request could not be loaded',
      line: 'Check your connection and try again.',
      tone: 'amber',
    },
  }

/** Icon, heading and one line, then the way out: the old login page's own end screens. */
function EndScreen({
  icon,
  title,
  children,
  retry,
  lastOrganisationId,
}: {
  icon: ReactNode
  title: string
  children: ReactNode
  retry?: () => void
  lastOrganisationId?: string | null
}) {
  return (
    <div className="mx-auto my-auto w-full max-w-xl space-y-2 py-24 text-center">
      <div className="mx-auto flex justify-center py-2">{icon}</div>
      <h1 className="text-2xl font-semibold text-black dark:text-white">{title}</h1>
      {children}
      <div className="flex flex-wrap justify-center gap-2 pt-4">
        {retry && (
          <Button variant="secondary" icon={FaRedo} onClick={retry}>
            Try again
          </Button>
        )}
        <OrganisationHomeLink lastOrganisationId={lastOrganisationId} />
      </div>
    </div>
  )
}

/** A request that cannot be answered: a bad link, or one that is expired, denied or used. */
export function WebAuthEndState({
  state,
  retry,
  lastOrganisationId,
}: {
  state: EndState
  retry?: () => void
  /** The organisation the user last made a token in, which the way out can lead to. */
  lastOrganisationId?: string | null
}) {
  const { title, line, tone } = END_STATES[state]
  return (
    <EndScreen
      title={title}
      retry={retry}
      lastOrganisationId={lastOrganisationId}
      icon={
        tone === 'amber' ? (
          <FaExclamationTriangle className="text-amber-500" size="40" />
        ) : state === 'denied' ? (
          <FaTimesCircle className="text-neutral-500" size="40" />
        ) : (
          <FaCheckCircle className="text-neutral-500" size="40" />
        )
      }
    >
      <p className="text-lg text-neutral-500">{line}</p>
    </EndScreen>
  )
}

export type WebAuthOutcome =
  | { result: 'denied' }
  | {
      result: 'approved'
      kind: WebAuthTokenKind
      /** Who the CLI is now signed in as: an email, a service account or an Agent. */
      signedInAs: string
      /** The Agent's Workflow the token is for. */
      workflow: string | null
      tokenName: string
      /** "Expires on …" or "Never expires". */
      expiry: string
      /** "Pinned to …", when the token is pinned to a device. */
      pinnedTo: string | null
    }

const SIGNED_IN_AS: Record<WebAuthTokenKind, string> = {
  personal: '',
  service_account: 'the service account ',
  agent: 'the Agent ',
}

/** What the page shows once the user has answered. It stays put until the user leaves. */
export function WebAuthDone({ outcome }: { outcome: WebAuthOutcome }) {
  if (outcome.result === 'denied')
    return (
      <EndScreen
        title="Login denied"
        icon={<FaTimesCircle className="text-neutral-500" size="40" />}
      >
        <p className="text-lg text-neutral-500">No token was made. You can close this tab.</p>
      </EndScreen>
    )

  return (
    <EndScreen
      title="Login approved"
      icon={<FaCheckCircle className="text-emerald-500" size="40" />}
    >
      <p className="text-lg text-neutral-500">
        The Phase CLI is signed in as {SIGNED_IN_AS[outcome.kind]}
        <code className="break-all text-emerald-500">{outcome.signedInAs}</code>.
        <br />
        You can close this tab and go back to your terminal.
      </p>
      <p className="pt-2 text-sm text-neutral-500">
        {[
          outcome.tokenName,
          outcome.workflow && `Workflow ${outcome.workflow}`,
          outcome.expiry,
          outcome.pinnedTo,
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
    </EndScreen>
  )
}
