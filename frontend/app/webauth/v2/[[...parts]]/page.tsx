'use client'

import { use, useEffect, useState } from 'react'
import OnboardingNavbar from '@/components/layout/OnboardingNavbar'
import { WebAuthEndState } from '@/components/webauth/WebAuthEndState'
import { WebAuthRequest } from '@/components/webauth/WebAuthRequest'
import { WebAuthLink, openedWebAuthLink } from '@/utils/webAuthV2'

/**
 * The approval page of the relayed CLI login, `/webauth/v2#<request id>/<link key>`.
 *
 * The link is after the `#`, so only the browser has it: it is not in the request for this page.
 * The page owns everything under `/webauth/v2`. Anything but a request id followed by a link
 * key is not a link, and says so without asking the backend, so a link that was cut short is
 * never taken for one from an older CLI. A path after `/webauth/v2` is not a link either.
 */
export default function WebAuthV2(props: { params: Promise<{ parts?: string[] }> }) {
  const params = use(props.params)
  const hasPath = !!params.parts?.length

  // Not known until the browser is asked
  const [link, setLink] = useState<WebAuthLink | null | undefined>(undefined)
  useEffect(() => {
    const read = () => setLink(hasPath ? null : openedWebAuthLink())
    read()
    // Another link pasted over this one changes only what follows the `#`
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [hasPath])

  return (
    <div className="flex min-h-screen w-full flex-col px-4">
      <OnboardingNavbar userMenu={false} />
      {link === undefined ? null : link ? (
        <WebAuthRequest key={link.sessionId} link={link} />
      ) : (
        <WebAuthEndState state="invalid" />
      )}
    </div>
  )
}
