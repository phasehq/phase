'use client'

import { use, useMemo } from 'react'
import OnboardingNavbar from '@/components/layout/OnboardingNavbar'
import { WebAuthEndState } from '@/components/webauth/WebAuthEndState'
import { WebAuthRequest } from '@/components/webauth/WebAuthRequest'
import { parseWebAuthLink } from '@/utils/webAuthV2'

/**
 * The approval page of the relayed CLI login, `/webauth/v2/<request id>/<link key>`.
 *
 * It owns everything under `/webauth/v2`. Anything but a request id followed by a link key is
 * not a link, and says so without asking the backend, so a link that was cut short is never
 * taken for one from an older CLI.
 */
export default function WebAuthV2(props: { params: Promise<{ parts?: string[] }> }) {
  const params = use(props.params)
  const link = useMemo(() => parseWebAuthLink(params.parts), [params.parts])

  return (
    <div className="flex min-h-screen w-full flex-col px-4">
      <OnboardingNavbar userMenu={false} />
      {link ? <WebAuthRequest link={link} /> : <WebAuthEndState state="invalid" />}
    </div>
  )
}
