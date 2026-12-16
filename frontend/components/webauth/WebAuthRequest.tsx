'use client'

import { useCallback, useContext, useEffect, useState } from 'react'
import { useQuery } from '@apollo/client'
import { useRouter } from 'next/navigation'
import { GetWebAuthSessionQuery, GetWebAuthSessionQueryVariables } from '@/apollo/graphql'
import { handleSignout } from '@/apollo/client'
import Spinner from '@/components/common/Spinner'
import { WebAuthApproval } from '@/components/webauth/WebAuthApproval'
import { WebAuthDone, WebAuthEndState, WebAuthOutcome } from '@/components/webauth/WebAuthEndState'
import { organisationContext } from '@/contexts/organisationContext'
import { GetWebAuthSession } from '@/graphql/queries/webauth/getWebAuthSession.gql'
import {
  WEBAUTH_ERROR_CODES,
  WebAuthLink,
  WebAuthRefusal,
  WebAuthRequestState,
  isLinksSessionKey,
  isSignedOutError,
  loginPathFor,
  webAuthErrorCode,
  webAuthLinkPath,
  webAuthRequestState,
} from '@/utils/webAuthV2'

const Loading = () => (
  <div className="mx-auto my-auto">
    <Spinner size="xl" />
  </div>
)

/**
 * A well-formed link: loads the login request and shows the approval form, or the state the
 * request has ended in.
 */
export function WebAuthRequest({ link }: { link: WebAuthLink }) {
  const router = useRouter()
  const { organisations } = useContext(organisationContext)

  const [outcome, setOutcome] = useState<WebAuthOutcome | null>(null)
  const [ended, setEnded] = useState<Exclude<WebAuthRefusal, 'retry'> | null>(null)
  const [signedOut, setSignedOut] = useState(false)

  const {
    data: latest,
    previousData,
    error,
    refetch,
  } = useQuery<GetWebAuthSessionQuery, GetWebAuthSessionQueryVariables>(GetWebAuthSession, {
    variables: { sessionId: link.sessionId, linkKey: link.linkKey },
    fetchPolicy: 'network-only',
    // The page shows a failed load itself
    context: { suppressGlobalErrorToast: true },
  })

  // A later look that fails keeps what the last good one found
  const data = latest ?? previousData

  // The backend hands over the request's key. The page trusts only its link, so the key must
  // be the one the link stands for before anything is shown or sealed.
  const sessionKey = data?.webAuthSession?.publicKey
  const [keyIsTheLinks, setKeyIsTheLinks] = useState<boolean | null>(null)
  useEffect(() => {
    if (!data?.webAuthSession) return
    let current = true
    isLinksSessionKey(sessionKey, link)
      .then((matches) => {
        if (current) setKeyIsTheLinks(matches)
      })
      .catch(() => {
        if (current) setKeyIsTheLinks(false)
      })
    return () => {
      current = false
    }
  }, [data?.webAuthSession, sessionKey, link])

  // A session that has ended sends the user to sign in and back to this link. The session
  // cookie can outlive the session, so the page loads and its first request is what fails.
  const linkPath = webAuthLinkPath(link)
  const toSignIn = useCallback(() => {
    setSignedOut(true)
    void handleSignout(loginPathFor(linkPath))
  }, [linkPath])

  useEffect(() => {
    if (error && isSignedOutError(error)) toSignIn()
  }, [error, toSignIn])

  useEffect(() => {
    if (organisations?.length === 0) router.push('/onboard')
  }, [organisations, router])

  // A request lives ten minutes. Look once when its time is up, so a page left open says so.
  const answered = outcome !== null || ended !== null
  const expiresAt = data?.webAuthSession?.expiresAt as string | null | undefined
  useEffect(() => {
    if (!expiresAt || answered) return
    const wait = Date.parse(expiresAt) - Date.now()
    if (!Number.isFinite(wait)) return
    const timer = window.setTimeout(() => void refetch().catch(() => {}), Math.max(wait, 0) + 1000)
    return () => window.clearTimeout(timer)
  }, [expiresAt, answered, refetch])

  const recheck = useCallback(async (): Promise<WebAuthRequestState | null> => {
    try {
      const result = await refetch()
      return webAuthRequestState(result.data?.webAuthSession)
    } catch (failure) {
      if (isSignedOutError(failure)) toSignIn()
      return null
    }
  }, [refetch, toSignIn])

  const lastOrganisationId = data?.webAuthLastOrganisationId ?? null

  // The user's own answer stays on screen, whatever the request turns into afterwards
  if (outcome) return <WebAuthDone outcome={outcome} />
  if (ended) return <WebAuthEndState state={ended} lastOrganisationId={lastOrganisationId} />
  if (signedOut || (error && isSignedOutError(error))) return <Loading />
  if (!organisations || organisations.length === 0) return <Loading />
  // The link key is not this request's: the backend shows the request to no one else
  if (error && webAuthErrorCode(error) === WEBAUTH_ERROR_CODES.linkInvalid)
    return <WebAuthEndState state="invalid" lastOrganisationId={lastOrganisationId} />
  if (!data) {
    return error ? (
      <WebAuthEndState state="failed" retry={() => void refetch().catch(() => {})} />
    ) : (
      <Loading />
    )
  }

  const state = webAuthRequestState(data.webAuthSession)
  if (state !== 'pending' || !data.webAuthSession)
    return (
      <WebAuthEndState
        state={state === 'pending' ? 'expired' : state}
        lastOrganisationId={lastOrganisationId}
      />
    )
  if (keyIsTheLinks === null) return <Loading />
  if (!keyIsTheLinks)
    return <WebAuthEndState state="invalid" lastOrganisationId={lastOrganisationId} />

  return (
    <WebAuthApproval
      link={link}
      session={data.webAuthSession}
      lastOrganisationId={lastOrganisationId}
      organisations={organisations}
      recheck={recheck}
      onEnded={setEnded}
      onDone={setOutcome}
      onSignedOut={toSignIn}
    />
  )
}
