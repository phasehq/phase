'use client'

import { FormEvent, useContext, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery } from '@apollo/client'
import { RadioGroup } from '@headlessui/react'
import clsx from 'clsx'
import { useRouter } from 'next/navigation'
import {
  FaArrowRight,
  FaCheck,
  FaCheckCircle,
  FaExternalLinkAlt,
  FaPlus,
  FaTimes,
} from 'react-icons/fa'
import { FaRobot, FaUserLarge } from 'react-icons/fa6'
import { SiGnometerminal } from 'react-icons/si'
import { toast } from 'react-toastify'
import {
  CreateAgentTokenOpMutation,
  CreateAgentTokenOpMutationVariables,
  CreateNewUserTokenMutation,
  CreateNewUserTokenMutationVariables,
  CreateSaTokenMutation,
  CreateSaTokenMutationVariables,
  CreateServerSideSaTokenMutation,
  CreateServerSideSaTokenMutationVariables,
  DeleteServiceAccountTokenOpMutation,
  DeleteServiceAccountTokenOpMutationVariables,
  DenyWebAuthSessionOpMutation,
  DenyWebAuthSessionOpMutationVariables,
  GetAgentsQuery,
  GetAgentsQueryVariables,
  GetWebAuthServiceAccountsQuery,
  GetWebAuthServiceAccountsQueryVariables,
  MintAgentTokenOpMutation,
  MintAgentTokenOpMutationVariables,
  OrganisationType,
  RoleType,
  ServiceAccountType,
  RevokeAgentTokenOpMutation,
  RevokeAgentTokenOpMutationVariables,
  RevokeUserTokenMutation,
  RevokeUserTokenMutationVariables,
  SubmitWebAuthTokenOpMutation,
  SubmitWebAuthTokenOpMutationVariables,
  WebAuthSessionType,
} from '@/apollo/graphql'
import UnlockKeyringDialog from '@/components/auth/UnlockKeyringDialog'
import { agentHarnessMeta, agentHarnessOptions } from '@/components/agents/AgentBrandIcons'
import { CreateAgentDialog } from '@/components/agents/AgentDialogs'
import { isAgentActive } from '@/components/agents/AgentEnums'
import { AgentSelect } from '@/components/agents/AgentSelect'
import { AgentBadge, agentCardSurface } from '@/components/agents/AgentUI'
import { Alert } from '@/components/common/Alert'
import { Avatar } from '@/components/common/Avatar'
import { Button } from '@/components/common/Button'
import { Checkbox } from '@/components/common/Checkbox'
import { Input } from '@/components/common/Input'
import Spinner from '@/components/common/Spinner'
import { RoleLabel } from '@/components/users/RoleLabel'
import { WebAuthDevice } from '@/components/webauth/WebAuthDeviceCard'
import { WebAuthPicker } from '@/components/webauth/WebAuthPicker'
import { WebAuthOutcome } from '@/components/webauth/WebAuthEndState'
import { KeyringContext } from '@/contexts/keyringContext'
import { organisationContext } from '@/contexts/organisationContext'
import { useSession, useUser } from '@/contexts/userContext'
import {
  CreateAgentTokenOp,
  MintAgentTokenOp,
  RevokeAgentTokenOp,
} from '@/graphql/mutations/agents/manageAgents.gql'
import { CreateServerSideSAToken } from '@/graphql/mutations/service-accounts/createServerSideServiceAccountToken.gql'
import { CreateSAToken } from '@/graphql/mutations/service-accounts/createServiceAccountToken.gql'
import { DeleteServiceAccountTokenOp } from '@/graphql/mutations/service-accounts/deleteServiceAccountToken.gql'
import { CreateNewUserToken } from '@/graphql/mutations/users/createUserToken.gql'
import { RevokeUserToken } from '@/graphql/mutations/users/deleteUserToken.gql'
import { DenyWebAuthSessionOp } from '@/graphql/mutations/webauth/denyWebAuthSession.gql'
import { SubmitWebAuthTokenOp } from '@/graphql/mutations/webauth/submitWebAuthToken.gql'
import { GetAgents } from '@/graphql/queries/agents/getAgents.gql'
import { GetWebAuthServiceAccounts } from '@/graphql/queries/webauth/getWebAuthServiceAccounts.gql'
import { describeAccessBeyondCaller, userHasPermission } from '@/utils/access/permissions'
import { agentPath } from '@/utils/agents/routes'
import {
  OrganisationKeyring,
  decryptAsymmetric,
  generateUserToken,
  getUserKxPrivateKey,
  getUserKxPublicKey,
} from '@/utils/crypto'
import { agentTokenRoute, generateAgentToken, unwrapAgentKeyring } from '@/utils/crypto/agents'
import { generateSAToken } from '@/utils/crypto/service-accounts'
import {
  getDeviceKey,
  getDevicePassword,
  getMemberDeviceKey,
  getWebAuthExpiry,
  setWebAuthExpiry,
} from '@/utils/localStorage'
import { capTokenName, deviceKeyKindLabel } from '@/utils/tokens'
import { pinnedDeviceLabel } from '@/utils/tokens'
import {
  WEBAUTH_TOKEN_KINDS,
  WebAuthExpiry,
  WebAuthLink,
  WebAuthRefusal,
  WebAuthRequestState,
  WebAuthStep,
  WebAuthTokenKind,
  accountInitPathFor,
  buildWebAuthPayload,
  canPinToken,
  defaultWebAuthOrganisation,
  chooseWebAuthExpiry,
  describeWebAuthExpiry,
  initialTokenKind,
  initialWebAuthExpiry,
  isLinksSessionKey,
  isNotReachedError,
  isRefusedByBackend,
  isRequestableLifetime,
  isSignedOutError,
  organisationSignInBlock,
  ownServiceAccountHandler,
  refusalMessage,
  sealForLogin,
  serviceAccountTokenRoute,
  shouldSaveWebAuthExpiry,
  summariseWebAuthExpiry,
  webAuthExpiryOptions,
  webAuthErrorCode,
  webAuthExpiryTimestamp,
  webAuthLinkPath,
  webAuthRefusal,
} from '@/utils/webAuthV2'

const TOKEN_NAME_MAX = 64

// The page shows what a refusal means itself, so the global toast stays out of it
const QUIET = { context: { suppressGlobalErrorToast: true } }

/** The backend answered without an error and without the thing asked for. */
class NotDone extends Error {}

type MadeToken = { kind: WebAuthTokenKind; id: string }

function FieldLabel({
  children,
  htmlFor,
  action,
}: {
  children: React.ReactNode
  htmlFor?: string
  /** Shown at the far end of the label's line, such as a link to what is chosen. */
  action?: React.ReactNode
}) {
  if (!action)
    return (
      <label className="mb-2 block text-xs text-neutral-500" htmlFor={htmlFor}>
        {children}
      </label>
    )
  return (
    <div className="mb-2 flex items-center justify-between gap-2">
      <label className="block text-xs text-neutral-500" htmlFor={htmlFor}>
        {children}
      </label>
      {action}
    </div>
  )
}

/**
 * Whether this browser kept something that unlocks the member's keyring without asking, the
 * same places the unlock dialog looks in.
 */
const hasSavedUnlock = (
  user: { authMethod?: string | null; userId?: string | null } | null | undefined,
  memberId: string | null
): boolean => {
  if (user?.authMethod === 'password' && user.userId && getDeviceKey(user.userId)) return true
  return !!memberId && (!!getMemberDeviceKey(memberId) || !!getDevicePassword(memberId))
}

/**
 * Why an organisation cannot be signed in to from this session, in a few words, or null when it
 * can. `named` says it of that organisation by name, for a line that stands alone.
 */
const organisationBlockNote = (
  item: OrganisationType,
  user: Parameters<typeof organisationSignInBlock>[1],
  named?: string
): string | null => {
  const block = organisationSignInBlock(item, user)
  if (block === 'sso') {
    const provider = item.ssoProviders?.find((entry) => entry?.enabled)?.name || 'SSO'
    return named ? `Sign in with ${provider} to use ${named}.` : 'SSO required'
  }
  if (block === 'deleted') return named ? `${named} is pending deletion.` : 'pending deletion'
  return null
}

const VIEW_LINK =
  'inline-flex items-center gap-1 text-xs font-medium text-emerald-600 hover:text-emerald-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:cursor-not-allowed disabled:opacity-60 dark:text-emerald-400'

const serviceAccountPath = (team: string, accountId: string) =>
  `/${team}/access/service-accounts/${accountId}`

/** A small tile holding one mark, as the Agent screens show an AI tool. */
function MarkTile({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className="grid size-6 shrink-0 place-items-center rounded-md bg-neutral-500/10"
    >
      {children}
    </span>
  )
}

// The AI tools an Agent can be made for. The generic entry is left out: its mark is the one a
// service account has.
const AGENT_MARKS = agentHarnessOptions('').filter((meta) => meta.value !== 'other')

/**
 * The harness of a new Agent for the AI tool the CLI says it runs under ("claude-code"), or
 * none when the CLI names no tool or one an Agent is not made for.
 */
const harnessForAITool = (aiTool: string | null | undefined): string => {
  const value = (aiTool ?? '').trim().toLowerCase().replace(/-/g, '_')
  return AGENT_MARKS.some((meta) => meta.value === value) ? value : ''
}

/** What a kind of login is, at a glance: a person, a machine, or the AI tools. */
function KindMarks({
  kind,
  user,
}: {
  kind: WebAuthTokenKind
  /** Who is signed in: a personal access token is theirs, so it carries their picture. */
  user?: { name?: string | null; email?: string | null; image?: string | null } | null
}) {
  if (kind === 'agent')
    return (
      <span className="flex items-center gap-1" data-testid="webauth-kind-marks-agent">
        {AGENT_MARKS.map(({ value, label, Icon, iconClass }) => (
          <MarkTile key={value} title={label}>
            <Icon aria-hidden="true" className={clsx('size-3.5', iconClass)} />
          </MarkTile>
        ))}
      </span>
    )
  if (kind === 'personal' && user)
    return (
      <span className="flex items-center" data-testid="webauth-kind-marks-personal">
        <Avatar user={user} size="xs" showTitle={false} />
      </span>
    )
  const Icon = kind === 'personal' ? FaUserLarge : FaRobot
  return (
    <span className="flex items-center" data-testid={`webauth-kind-marks-${kind}`}>
      <MarkTile>
        <Icon aria-hidden="true" className="size-3.5 text-neutral-500" />
      </MarkTile>
    </span>
  )
}

/** One choice in a list of cards: a title, one line under it, and a tick when chosen. */
const choiceCard = ({
  checked,
  active,
  disabled,
}: {
  checked: boolean
  active: boolean
  disabled: boolean
}) =>
  clsx(
    // The surface of the cards on an Agent's page, and their look when one is selected
    agentCardSurface(checked ? 'selected' : false),
    'flex items-start gap-2.5 p-3 transition focus:outline-none',
    disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
    !disabled && !checked && 'hover:border-neutral-500/40',
    active && !checked && 'ring-2 ring-emerald-500/10'
  )

/**
 * A pending CLI login request: the code to compare, the machine asking, what to sign it in as,
 * and Deny and Approve. Approving makes the token here in the browser, seals it to the key from
 * the link and hands the sealed copy to the backend for the CLI to collect.
 */
export function WebAuthApproval({
  link,
  session,
  lastOrganisationId = null,
  organisations,
  recheck,
  onEnded,
  onDone,
  onSignedOut,
}: {
  link: WebAuthLink
  session: WebAuthSessionType
  /** The organisation the user last made a token in, as the backend reads it from their tokens. */
  lastOrganisationId?: string | null
  organisations: OrganisationType[]
  /** Load the request again and say where it stands. Null when it could not be loaded. */
  recheck: () => Promise<WebAuthRequestState | null>
  /** The request turned out to be unanswerable: a wrong key, or expired, denied or used. */
  onEnded: (state: Exclude<WebAuthRefusal, 'retry'>) => void
  onDone: (outcome: WebAuthOutcome) => void
  onSignedOut: () => void
}) {
  const router = useRouter()
  const { user } = useUser()
  const { data: userSession } = useSession()
  const { activeOrganisation, setActiveOrganisation } = useContext(organisationContext)
  const { keyring } = useContext(KeyringContext)

  const linkPath = webAuthLinkPath(link)

  // The list is polled, so the chosen organisation is read from it and not from the copy that
  // was made active
  const chosen = activeOrganisation
    ? organisations.find((item) => item.id === activeOrganisation.id) ?? null
    : null
  const organisation = chosen && organisationSignInBlock(chosen, user) === null ? chosen : null
  const organisationId = organisation?.id
  const memberId = organisation?.memberId ?? null
  const permissions = organisation?.role?.permissions ?? null

  // With no organisation active the page opens on one: the one the user last made a token in,
  // else one they own. Once, so a later choice is never overridden. Nothing is kept in the
  // browser for this: approving here makes a token, which is what the backend reads next time.
  const openedOn = useRef(false)
  useEffect(() => {
    if (openedOn.current || activeOrganisation || organisations.length === 0) return
    openedOn.current = true
    const first = defaultWebAuthOrganisation(organisations, user, lastOrganisationId)
    if (first) setActiveOrganisation(first)
  }, [activeOrganisation, organisations, user, lastOrganisationId, setActiveOrganisation])

  // A member whose account keys were never set up in this organisation does that first, then
  // comes back to this link
  const needsAccountKeys = !!organisation && !organisation.keyring
  const accountInitPath = organisation ? accountInitPathFor(organisation.name, linkPath) : null
  // Sent there at once only when there is no other organisation to choose
  const onlyChoice =
    organisations.filter((item) => organisationSignInBlock(item, user) === null).length === 1
  const sendToAccountInit = needsAccountKeys && onlyChoice
  const sentTo = useRef<string | null>(null)
  useEffect(() => {
    if (!sendToAccountInit || !accountInitPath || sentTo.current === accountInitPath) return
    sentTo.current = accountInitPath
    router.push(accountInitPath)
  }, [sendToAccountInit, accountInitPath, router])

  const [kind, setKind] = useState<WebAuthTokenKind>(() => initialTokenKind(session.requestedType))
  const [name, setName] = useState(() => capTokenName(session.tokenName ?? '', TOKEN_NAME_MAX))
  const [pinTicked, setPinTicked] = useState(true)
  // With it on, the CLI keeps this token's key share on disk for PHASE_OFFLINE
  const [offlineTicked, setOfflineTicked] = useState(true)
  const [serviceAccountId, setServiceAccountId] = useState('')
  const [agentId, setAgentId] = useState('')
  const [workflowId, setWorkflowId] = useState('')
  const [working, setWorking] = useState<'approve' | 'deny' | null>(null)
  // The sudo password is asked for when Approve needs the keyring, never for choosing an
  // organisation. Approving then carries on by itself once the keyring is open.
  const [unlockWanted, setUnlockWanted] = useState(false)
  const [approveOnceUnlocked, setApproveOnceUnlocked] = useState(false)
  const createOnceUnlocked = useRef<(() => void) | null>(null)

  const requestedLifetime = isRequestableLifetime(session.requestedLifetime)
    ? session.requestedLifetime
    : null
  // The saved expiry belongs to a membership, so it is read again when the organisation
  // changes. A choice the user has already made on this page is left alone.
  const [savedLifetime, setSavedLifetime] = useState<number | null>(() =>
    memberId ? getWebAuthExpiry(memberId) : null
  )
  const [expiry, setExpiry] = useState<WebAuthExpiry>(() =>
    initialWebAuthExpiry(requestedLifetime, memberId ? getWebAuthExpiry(memberId) : null)
  )
  useEffect(() => {
    const saved = memberId ? getWebAuthExpiry(memberId) : null
    setSavedLifetime(saved)
    setExpiry((current) =>
      current.source === 'chosen' ? current : initialWebAuthExpiry(requestedLifetime, saved)
    )
  }, [memberId, requestedLifetime])

  // A service account or Agent chosen in one organisation means nothing in another
  useEffect(() => {
    setServiceAccountId('')
    setAgentId('')
    setWorkflowId('')
    setUnlockWanted(false)
    setApproveOnceUnlocked(false)
    createOnceUnlocked.current = null
  }, [organisationId])

  const canMintAgentTokens =
    !!permissions &&
    userHasPermission(permissions, 'Agents', 'read') &&
    userHasPermission(permissions, 'AgentTokens', 'create')
  // A member who may make Agents can make one here, without leaving the login
  const canCreateAgents =
    canMintAgentTokens && !!permissions && userHasPermission(permissions, 'Agents', 'create')
  // The AI tool the CLI says it runs under, when it is one an Agent can be made for
  const reportedHarness = harnessForAITool(session.client?.aiTool)
  const canCreateServiceAccounts =
    !!permissions && userHasPermission(permissions, 'ServiceAccounts', 'create')

  const {
    data: accountsData,
    loading: accountsLoading,
    refetch: refetchAccounts,
  } = useQuery<GetWebAuthServiceAccountsQuery, GetWebAuthServiceAccountsQueryVariables>(
    GetWebAuthServiceAccounts,
    {
      variables: { orgId: organisationId ?? '' },
      skip: !organisationId || needsAccountKeys || kind !== 'service_account',
      fetchPolicy: 'cache-and-network',
    }
  )
  const { data: agentsData, loading: agentsLoading } = useQuery<
    GetAgentsQuery,
    GetAgentsQueryVariables
  >(GetAgents, {
    variables: { organisationId: organisationId ?? '' },
    skip: !organisationId || needsAccountKeys || kind !== 'agent' || !canMintAgentTokens,
    fetchPolicy: 'cache-and-network',
  })

  const [createUserToken] = useMutation<
    CreateNewUserTokenMutation,
    CreateNewUserTokenMutationVariables
  >(CreateNewUserToken, QUIET)
  const [createAccountToken] = useMutation<CreateSaTokenMutation, CreateSaTokenMutationVariables>(
    CreateSAToken,
    QUIET
  )
  const [createServerSideAccountToken] = useMutation<
    CreateServerSideSaTokenMutation,
    CreateServerSideSaTokenMutationVariables
  >(CreateServerSideSAToken, QUIET)
  const [mintAgentToken] = useMutation<MintAgentTokenOpMutation, MintAgentTokenOpMutationVariables>(
    MintAgentTokenOp,
    QUIET
  )
  const [createAgentToken] = useMutation<
    CreateAgentTokenOpMutation,
    CreateAgentTokenOpMutationVariables
  >(CreateAgentTokenOp, QUIET)
  const [deleteUserToken] = useMutation<RevokeUserTokenMutation, RevokeUserTokenMutationVariables>(
    RevokeUserToken,
    QUIET
  )
  const [deleteAccountToken] = useMutation<
    DeleteServiceAccountTokenOpMutation,
    DeleteServiceAccountTokenOpMutationVariables
  >(DeleteServiceAccountTokenOp, QUIET)
  const [revokeAgentToken] = useMutation<
    RevokeAgentTokenOpMutation,
    RevokeAgentTokenOpMutationVariables
  >(RevokeAgentTokenOp, QUIET)
  const [submitToken] = useMutation<
    SubmitWebAuthTokenOpMutation,
    SubmitWebAuthTokenOpMutationVariables
  >(SubmitWebAuthTokenOp, QUIET)
  const [denySession] = useMutation<
    DenyWebAuthSessionOpMutation,
    DenyWebAuthSessionOpMutationVariables
  >(DenyWebAuthSessionOp, QUIET)

  const accounts = (accountsData?.serviceAccounts ?? []).flatMap((item) => (item ? [item] : []))
  // A service account made in another tab shows up once the person comes back to this one
  const noAccounts = kind === 'service_account' && !!accountsData && accounts.length === 0
  useEffect(() => {
    if (!noAccounts) return
    const refresh = () => void refetchAccounts?.()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [noAccounts, refetchAccounts])
  // The server refuses a token for an account that holds more access than the user does
  const accountUsable = (item: (typeof accounts)[number]) =>
    (!!ownServiceAccountHandler(item) || item.serverSideKeyManagementEnabled === true) &&
    describeAccessBeyondCaller(item.accessBeyondCaller) === ''
  const account = accounts.find((item) => item.id === serviceAccountId) ?? null
  const accountRoute = account ? serviceAccountTokenRoute(account, !!keyring) : null
  const accountRouteUnlocked = account ? serviceAccountTokenRoute(account, true) : null

  const agents = (agentsData?.agents ?? []).flatMap((item) =>
    item && isAgentActive(item.status) && item.workflows.some(Boolean) ? [item] : []
  )
  const agentUsable = (item: (typeof agents)[number]) => agentTokenRoute(item, true) !== null
  const agent = agents.find((item) => item.id === agentId) ?? null
  const agentRoute = agent ? agentTokenRoute(agent, !!keyring) : null
  const workflows = (agent?.workflows ?? []).flatMap((item) => (item ? [item] : []))
  const workflow = workflows.find((item) => item.id === workflowId) ?? null

  // A new Agent comes back with its Default Workflow: both are chosen for the login
  const chooseNewAgent = (id: string, newWorkflowId: string) => {
    setAgentId(id)
    setWorkflowId(newWorkflowId)
  }

  const chooseAgent = (id: string) => {
    setAgentId(id)
    const first = agents.find((item) => item.id === id)?.workflows.find(Boolean)
    setWorkflowId(first?.id ?? '')
  }

  const openCreateAgent = (open: () => void) => {
    if (keyring) return open()
    createOnceUnlocked.current = open
    setUnlockWanted(true)
  }
  useEffect(() => {
    if (!keyring || !createOnceUnlocked.current) return
    const open = createOnceUnlocked.current
    createOnceUnlocked.current = null
    open()
  }, [keyring])

  const pinOffered = canPinToken(!!session.device)
  const pinned = pinOffered && pinTicked
  // An Agent login is checked by the Console on every call, so it is never kept for offline use
  const offlineOffered = kind !== 'agent'
  const offlineAccess = offlineOffered && offlineTicked

  const tokenName = name.trim()
  // A locked keyring does not hold Approve back: Approve is what asks for it
  const kindReady =
    kind === 'personal'
      ? true
      : kind === 'service_account'
        ? !!account && accountUsable(account) && accountRouteUnlocked !== null
        : canMintAgentTokens && !!agent && agentUsable(agent) && !!workflow
  const unlockFirst =
    kind === 'personal'
      ? !keyring
      : kind === 'service_account'
        ? accountRoute === null && accountRouteUnlocked !== null
        : agentRoute === null && !!agent && agentUsable(agent)
  const canApprove = !!organisation && !needsAccountKeys && tokenName !== '' && kindReady

  const removeToken = async (made: MadeToken) => {
    try {
      if (made.kind === 'personal') await deleteUserToken({ variables: { tokenId: made.id } })
      else if (made.kind === 'service_account')
        await deleteAccountToken({ variables: { id: made.id } })
      else await revokeAgentToken({ variables: { tokenId: made.id } })
    } catch {
      toast.warning(
        `The token "${tokenName}" was made but could not be removed. Delete it yourself.`
      )
    }
  }

  const afterFailure = async (step: WebAuthStep, error: unknown) => {
    if (isSignedOutError(error)) {
      onSignedOut()
      return
    }
    if (isNotReachedError(error)) {
      toast.error('The Console could not be reached. Try again.')
      return
    }
    if (!(error instanceof NotDone) && !isRefusedByBackend(error)) {
      // Something failed here in the browser
      toast.error(refusalMessage(error, 'Something went wrong. Try again.'))
      return
    }
    const code = webAuthErrorCode(error)
    const stateAfter = await recheck()
    if (stateAfter === null && code === null) {
      toast.error('This login request could not be checked. Try again.')
      return
    }
    const refusal = webAuthRefusal(step, stateAfter ?? 'pending', code)
    if (refusal === 'retry') toast.error(refusalMessage(error, 'Something went wrong. Try again.'))
    else onEnded(refusal)
  }

  const approve = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!organisation || !canApprove || working) return
    if (unlockFirst) {
      setUnlockWanted(true)
      setApproveOnceUnlocked(true)
      return
    }
    setWorking('approve')

    let made: MadeToken | null = null
    let step: WebAuthStep = 'token'
    try {
      // No token is made for a request whose key is not the one the link stands for
      if (!(await isLinksSessionKey(session.publicKey, link))) {
        onEnded('invalid')
        return
      }
      const expiresAt = webAuthExpiryTimestamp(expiry.lifetime)
      const pin = pinned ? { pinSessionId: link.sessionId, pinSessionKey: link.linkKey } : {}
      let pss: string
      let email: string | undefined
      let signedInAs: string

      if (kind === 'personal') {
        if (!keyring) throw new Error('Unlock your keyring to continue.')
        const userKxKeys = {
          publicKey: await getUserKxPublicKey(keyring.publicKey),
          privateKey: await getUserKxPrivateKey(keyring.privateKey),
        }
        const { pssUser, mutationPayload } = await generateUserToken(
          organisation.id,
          userKxKeys,
          tokenName,
          expiresAt
        )
        const { data } = await createUserToken({
          variables: { ...mutationPayload, ...pin, offlineAccess },
        })
        const id = data?.createUserToken?.userToken?.id
        if (!data?.createUserToken?.ok || !id) throw new NotDone()
        made = { kind, id }
        pss = pssUser
        email = userSession?.user?.email ?? ''
        signedInAs = email
      } else if (kind === 'service_account') {
        if (!account) throw new Error('Choose a service account.')
        const route = serviceAccountTokenRoute(account, !!keyring)
        const handler = ownServiceAccountHandler(account)
        if (route === 'client' && handler && keyring) {
          // The user is one of the account's handlers: its keys are unwrapped here
          const userKxKeys = {
            publicKey: await getUserKxPublicKey(keyring.publicKey),
            privateKey: await getUserKxPrivateKey(keyring.privateKey),
          }
          const accountKeys = JSON.parse(
            await decryptAsymmetric(
              handler.wrappedKeyring,
              userKxKeys.privateKey,
              userKxKeys.publicKey
            )
          ) as OrganisationKeyring
          const { pssService, mutationPayload } = await generateSAToken(
            account.id,
            accountKeys,
            tokenName,
            expiresAt
          )
          const { data } = await createAccountToken({
            variables: { ...mutationPayload, ...pin, offlineAccess },
          })
          const id = data?.createServiceAccountToken?.token?.id
          if (!id) throw new NotDone()
          made = { kind, id }
          pss = pssService
        } else if (route === 'server') {
          // The account's keys are managed on the server, which makes the token
          const { data } = await createServerSideAccountToken({
            variables: {
              serviceAccountId: account.id,
              name: tokenName,
              expiry: expiresAt,
              ...pin,
              offlineAccess,
            },
          })
          const created = data?.createServerSideServiceAccountToken
          if (!created?.tokenString) throw new NotDone()
          if (created.token?.id) made = { kind, id: created.token.id }
          pss = created.tokenString
        } else {
          throw new Error(
            'You are not a handler for this service account and server-side key management is not enabled.'
          )
        }
        signedInAs = account.name
      } else {
        if (!agent || !workflow) throw new Error('Choose an Agent and a Workflow.')
        const route = agentTokenRoute(agent, !!keyring)
        const variables = {
          agentId: agent.id,
          workflowId: workflow.id,
          name: tokenName,
          expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
          ...pin,
        }
        const agentKeyring =
          route === 'client' && agent.wrappedKeyring && keyring
            ? await unwrapAgentKeyring(agent.wrappedKeyring, keyring, agent.identityKey).catch(
                (error) => {
                  if (!agent.serverSideKeyManagementEnabled) throw error
                  return null
                }
              )
            : null
        if (agentKeyring) {
          const { pssAgent, mutationPayload } = await generateAgentToken(agentKeyring)
          const { data } = await createAgentToken({
            variables: { ...variables, ...mutationPayload },
          })
          const id = data?.createAgentToken?.token?.id
          if (!id) throw new NotDone()
          made = { kind, id }
          pss = pssAgent
        } else if (route) {
          const { data } = await mintAgentToken({ variables })
          const minted = data?.mintAgentToken?.minted
          if (!minted?.fullToken) throw new NotDone()
          made = { kind, id: minted.token.id }
          pss = minted.fullToken
        } else {
          throw new Error(
            "You do not hold this Agent's key and server-side key management is not enabled."
          )
        }
        signedInAs = agent.name
      }

      // Sealed to the request's key, which is checked against the link before anything is
      // sealed to it: the backend cannot name another
      step = 'submit'
      const sessionKey = session.publicKey ?? ''
      const wrappedPayload = buildWebAuthPayload({
        pss: await sealForLogin(pss, sessionKey, link, 'pss'),
        email:
          email === undefined ? undefined : await sealForLogin(email, sessionKey, link, 'email'),
        pinned,
        lifetime: expiry.lifetime,
      })

      const approved = () => {
        if (memberId && shouldSaveWebAuthExpiry(expiry)) setWebAuthExpiry(memberId, expiry.lifetime)
        onDone({
          result: 'approved',
          kind,
          signedInAs,
          workflow: kind === 'agent' ? workflow?.name ?? null : null,
          tokenName,
          expiry: summariseWebAuthExpiry(expiry.lifetime),
          pinnedTo: pinned ? pinnedDeviceLabel(session.device) : null,
        })
      }

      try {
        const { data } = await submitToken({
          variables: { sessionId: link.sessionId, wrappedPayload, linkKey: link.linkKey },
        })
        if (!data?.submitWebAuthToken?.ok) throw new NotDone()
      } catch (error) {
        // An answer that got lost on the way back: the sealed token may have arrived all the
        // same, and removing the token then would leave the CLI holding a dead one
        if (
          isNotReachedError(error) &&
          !isSignedOutError(error) &&
          (await recheck()) === 'complete'
        )
          return approved()
        throw error
      }
      approved()
    } catch (error) {
      // A token the CLI will never receive must not be left behind
      if (made) await removeToken(made)
      await afterFailure(step, error)
    } finally {
      setWorking(null)
    }
  }

  // The keyring was asked for by Approve, and is now open
  useEffect(() => {
    if (!approveOnceUnlocked || unlockFirst) return
    setApproveOnceUnlocked(false)
    void approve()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approveOnceUnlocked, unlockFirst])

  const deny = async () => {
    if (working) return
    setWorking('deny')
    try {
      const { data } = await denySession({
        variables: { sessionId: link.sessionId, linkKey: link.linkKey },
      })
      if (!data?.denyWebAuthSession?.ok) throw new NotDone()
      onDone({ result: 'denied' })
    } catch (error) {
      await afterFailure('deny', error)
    } finally {
      setWorking(null)
    }
  }

  if (sendToAccountInit)
    return (
      <div className="mx-auto my-auto">
        <Spinner size="xl" />
      </div>
    )

  const showOrganisations = organisations.length > 1 || !organisation

  return (
    <div className="mx-auto my-auto w-full max-w-2xl py-24">
      {/* The keyring follows the active organisation. It unlocks silently when this browser
          kept a key for it; otherwise the usual pop-up waits for Approve or for a new Agent. */}
      {organisation && !needsAccountKeys && (unlockWanted || hasSavedUnlock(user, memberId)) && (
        <UnlockKeyringDialog organisation={organisation} />
      )}

      <form
        onSubmit={approve}
        className={clsx(agentCardSurface(), 'text-zinc-900 dark:text-zinc-100')}
      >
        {/* What this is and which organisation it signs in to, as the card's own first line */}
        <header className="flex items-center justify-between gap-4 rounded-t-xl border-b border-neutral-500/20 bg-neutral-500/5 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <SiGnometerminal
              aria-hidden="true"
              className="size-4 shrink-0 text-zinc-700 dark:text-zinc-300"
            />
            <h1 className="truncate text-sm font-semibold">CLI authentication</h1>
          </div>
          {showOrganisations ? (
            <div className="flex shrink-0 items-center gap-2">
              <label htmlFor="webauth-organisation" className="text-xs text-neutral-500">
                Organisation
              </label>
              <div className="w-56">
                <AgentSelect
                  id="webauth-organisation"
                  size="xs"
                  value={organisation?.id ?? ''}
                  onChange={(id) => {
                    const next = organisations.find((item) => item.id === id)
                    if (next) setActiveOrganisation(next)
                  }}
                  placeholder="Choose an organisation"
                  disabled={working !== null}
                  options={organisations.map((item) => {
                    const note = organisationBlockNote(item, user)
                    return {
                      value: item.id,
                      label: note ? `${item.name} · ${note}` : item.name,
                      disabled: note !== null,
                      detail: item.role ? <RoleLabel role={item.role} size="xs" /> : undefined,
                    }
                  })}
                />
              </div>
            </div>
          ) : (
            organisation && (
              <div className="flex min-w-0 max-w-xs items-center gap-2 text-xs">
                <span className="shrink-0 text-neutral-500">Organisation</span>
                <span
                  className="min-w-0 truncate font-medium"
                  title={organisation.name}
                  data-testid="webauth-organisation"
                >
                  {organisation.name}
                </span>
                {organisation.role && <RoleLabel role={organisation.role} size="xs" />}
              </div>
            )
          )}
        </header>
        <WebAuthDevice session={session} link={link}>
          {session.device && organisation && !needsAccountKeys && (
            <div
              data-testid="webauth-pin"
              className={clsx(
                'flex items-start gap-3 rounded-lg border border-neutral-500/20 bg-neutral-500/5 p-3',
                working === null ? 'cursor-pointer' : 'cursor-not-allowed'
              )}
              onClick={() => {
                if (working === null) setPinTicked((ticked) => !ticked)
              }}
            >
              <Checkbox
                checked={pinned}
                onChange={setPinTicked}
                disabled={working !== null}
                aria-label="Pin this token to this device (DPoP)"
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                  Pin this token to this device (DPoP){' '}
                  <span className="font-normal text-neutral-500">(Recommended)</span>
                </div>
                <p className="mt-0.5 text-xs text-neutral-500">
                  Prevents token use in the case of exfiltration.
                </p>
              </div>
              <span className="shrink-0">
                <AgentBadge>{deviceKeyKindLabel(session.device.keyKind)}</AgentBadge>
              </span>
            </div>
          )}
        </WebAuthDevice>

        {!organisation && (
          <p className="px-4 py-4 text-xs text-neutral-500" data-testid="webauth-no-organisation">
            {(chosen && organisationBlockNote(chosen, user, chosen.name)) ||
              'Choose an organisation to continue.'}
          </p>
        )}

        {organisation && needsAccountKeys && accountInitPath && (
          <div className="space-y-3 px-4 py-4" data-testid="webauth-no-account-keys">
            <div className="space-y-1">
              <p className="text-sm font-medium">
                Your account keys in {organisation.name} are not set up yet.
              </p>
              <p className="text-xs text-neutral-500">
                Set them up to approve this login with {organisation.name}. This page opens again
                when you are done. Or choose another organisation.
              </p>
            </div>
            <Button
              type="button"
              variant="primary"
              icon={FaArrowRight}
              iconPosition="right"
              disabled={working !== null}
              onClick={() => router.push(accountInitPath)}
            >
              Set up account keys
            </Button>
          </div>
        )}

        <div
          className={clsx('space-y-6 px-4', organisation && !needsAccountKeys ? 'py-4' : 'hidden')}
        >
          {organisation && !needsAccountKeys && (
            <>
              <RadioGroup value={kind} onChange={setKind} disabled={working !== null}>
                <RadioGroup.Label as="div" className="mb-2 block text-xs text-neutral-500">
                  Sign in as
                </RadioGroup.Label>
                <div className="grid gap-2 sm:grid-cols-3">
                  {WEBAUTH_TOKEN_KINDS.map((option) => (
                    <RadioGroup.Option
                      key={option.value}
                      value={option.value}
                      className={choiceCard}
                    >
                      {({ checked }) => (
                        <span className="min-w-0 flex-1 space-y-2.5">
                          <span className="flex h-6 items-center justify-between gap-2">
                            <KindMarks kind={option.value} user={userSession?.user} />
                            {checked && (
                              <FaCheckCircle
                                aria-hidden="true"
                                className="size-4 shrink-0 text-emerald-500"
                              />
                            )}
                          </span>
                          <span className="block">
                            <RadioGroup.Label
                              as="span"
                              className="block text-sm font-medium text-zinc-900 dark:text-zinc-100"
                            >
                              {option.title}
                            </RadioGroup.Label>
                            <RadioGroup.Description
                              as="span"
                              className="mt-0.5 block text-xs text-neutral-500"
                            >
                              {option.line}
                            </RadioGroup.Description>
                          </span>
                        </span>
                      )}
                    </RadioGroup.Option>
                  ))}
                </div>
              </RadioGroup>

              {/* Every choice fills this one row, so choosing another does not move the rest */}
              <div className="min-h-[4.5rem]" data-testid="webauth-kind-row">
                {kind === 'personal' && (
                  <div>
                    <FieldLabel>Account</FieldLabel>
                    <div
                      data-testid="webauth-account"
                      className="flex h-10 min-w-0 items-center gap-2 rounded-md bg-zinc-100 px-3 text-sm text-zinc-800 ring-1 ring-inset ring-neutral-500/40 dark:bg-zinc-800 dark:text-zinc-100"
                    >
                      <span className="truncate">{userSession?.user?.email}</span>
                    </div>
                  </div>
                )}

                {kind === 'service_account' && (
                  <div>
                    <FieldLabel
                      htmlFor="webauth-service-account"
                      action={
                        account && (
                          <a
                            href={serviceAccountPath(organisation.name, account.id)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={VIEW_LINK}
                          >
                            View service account
                            <FaExternalLinkAlt aria-hidden="true" className="size-2.5" />
                            <span className="sr-only">(opens in a new tab)</span>
                          </a>
                        )
                      }
                    >
                      Service account
                    </FieldLabel>
                    {accountsLoading && !accountsData ? (
                      <Spinner size="sm" />
                    ) : accounts.length === 0 ? (
                      <p className="text-xs text-neutral-500">
                        There are no service accounts you can sign in as in this organisation.{' '}
                        {canCreateServiceAccounts && (
                          <a
                            href={`/${organisation.name}/access/service-accounts`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={VIEW_LINK}
                          >
                            Create a service account
                            <FaExternalLinkAlt aria-hidden="true" className="size-2.5" />
                            <span className="sr-only">(opens in a new tab)</span>
                          </a>
                        )}
                      </p>
                    ) : (
                      <WebAuthPicker
                        id="webauth-service-account"
                        value={serviceAccountId}
                        onChange={setServiceAccountId}
                        placeholder="Search service accounts"
                        heading={`Service accounts in ${organisation.name}`}
                        noun="service account"
                        disabled={working !== null}
                        required
                        options={accounts.map((item) => ({
                          value: item.id,
                          name: item.name,
                          icon: <Avatar serviceAccount={item as ServiceAccountType} size="sm" />,
                          detail: item.role ? (
                            <RoleLabel role={item.role as RoleType} size="xs" />
                          ) : undefined,
                          disabled: !accountUsable(item),
                          note: accountUsable(item) ? undefined : 'You cannot make a token for it',
                          href: serviceAccountPath(organisation.name, item.id),
                        }))}
                      />
                    )}
                  </div>
                )}

                {kind === 'agent' &&
                  (!canMintAgentTokens ? (
                    <Alert variant="warning" icon size="sm">
                      <span className="text-xs">
                        You do not have permission to make Agent tokens in this organisation.
                      </span>
                    </Alert>
                  ) : agentsLoading && !agentsData ? (
                    <Spinner size="sm" />
                  ) : agents.length === 0 ? (
                    <div className="flex flex-col items-center gap-2 text-center">
                      <p className="text-xs text-neutral-500">
                        There are no Agents you can sign in as in this organisation.
                      </p>
                      {/* The one thing to do here, so it sits in the middle */}
                      {canCreateAgents && (
                        <CreateAgentDialog
                          organisationId={organisation.id}
                          setupSteps={false}
                          upsell={false}
                          limitNotice
                          initialHarness={reportedHarness}
                          onCreated={chooseNewAgent}
                        >
                          {(open) => (
                            <Button
                              type="button"
                              icon={FaPlus}
                              disabled={working !== null}
                              onClick={() => openCreateAgent(open)}
                            >
                              Create Agent
                            </Button>
                          )}
                        </CreateAgentDialog>
                      )}
                    </div>
                  ) : (
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div className="min-w-0">
                        <FieldLabel
                          htmlFor="webauth-agent"
                          action={
                            <span className="flex items-center gap-3">
                              {agent && (
                                <a
                                  href={agentPath(organisation.name, agent.id)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={VIEW_LINK}
                                >
                                  View Agent
                                  <FaExternalLinkAlt aria-hidden="true" className="size-2.5" />
                                  <span className="sr-only">(opens in a new tab)</span>
                                </a>
                              )}
                              {canCreateAgents && (
                                <CreateAgentDialog
                                  organisationId={organisation.id}
                                  setupSteps={false}
                                  upsell={false}
                                  initialHarness={reportedHarness}
                                  onCreated={chooseNewAgent}
                                >
                                  {(open) => (
                                    <button
                                      type="button"
                                      className={VIEW_LINK}
                                      disabled={working !== null}
                                      onClick={() => openCreateAgent(open)}
                                    >
                                      <FaPlus aria-hidden="true" className="size-2.5" />
                                      New Agent
                                    </button>
                                  )}
                                </CreateAgentDialog>
                              )}
                            </span>
                          }
                        >
                          Agent
                        </FieldLabel>
                        <WebAuthPicker
                          id="webauth-agent"
                          value={agentId}
                          onChange={chooseAgent}
                          placeholder="Search Agents"
                          heading={`Agents in ${organisation.name}`}
                          noun="Agent"
                          disabled={working !== null}
                          required
                          options={agents.map((item) => {
                            const { Icon, iconClass, label } = agentHarnessMeta(item.harnessType)
                            return {
                              value: item.id,
                              name: item.name,
                              icon: (
                                <Icon aria-hidden="true" className={clsx('size-3.5', iconClass)} />
                              ),
                              detail: <span className="text-2xs text-neutral-500">{label}</span>,
                              disabled: !agentUsable(item),
                              note: agentUsable(item)
                                ? undefined
                                : "You do not hold this Agent's key",
                              href: agentPath(organisation.name, item.id),
                            }
                          })}
                        />
                      </div>
                      <div className="min-w-0">
                        <FieldLabel htmlFor="webauth-workflow">Workflow</FieldLabel>
                        <AgentSelect
                          id="webauth-workflow"
                          value={workflowId}
                          onChange={setWorkflowId}
                          placeholder="Choose a Workflow"
                          disabled={working !== null || !agent}
                          required
                          options={workflows.map((item) => ({ value: item.id, label: item.name }))}
                        />
                      </div>
                    </div>
                  ))}
              </div>

              {/* The token's name and its expiry share a line */}
              <div className="grid items-start gap-4 sm:grid-cols-2">
                <Input
                  id="webauth-token-name"
                  label="Token name"
                  value={name}
                  setValue={setName}
                  maxLength={TOKEN_NAME_MAX}
                  className="h-[2.375rem]"
                  disabled={working !== null}
                  required
                />

                <div className="min-w-0">
                  <FieldLabel htmlFor="webauth-expiry">Expires</FieldLabel>
                  <AgentSelect
                    id="webauth-expiry"
                    value={String(expiry.lifetime)}
                    onChange={(value) =>
                      setExpiry((current) => chooseWebAuthExpiry(current, Number(value)))
                    }
                    disabled={working !== null}
                    options={webAuthExpiryOptions(requestedLifetime, savedLifetime).map(
                      (option) => ({
                        value: String(option.lifetime),
                        label: option.label,
                      })
                    )}
                  />
                  <p className="mt-2 text-xs text-neutral-500">
                    {describeWebAuthExpiry(expiry.lifetime)}
                    {expiry.source === 'saved' && ' · Your saved choice on this browser.'}
                  </p>
                </div>
              </div>

              {/* A small choice under the token's own details */}
              <div
                data-testid="webauth-offline"
                aria-disabled={!offlineOffered || undefined}
                className={clsx(
                  'flex flex-wrap items-center gap-x-2 gap-y-1 text-xs',
                  offlineOffered && working === null ? 'cursor-pointer' : 'cursor-not-allowed'
                )}
                onClick={() => {
                  if (offlineOffered && working === null) setOfflineTicked((ticked) => !ticked)
                }}
              >
                <Checkbox
                  size="sm"
                  checked={offlineAccess}
                  onChange={setOfflineTicked}
                  disabled={!offlineOffered || working !== null}
                  aria-label="Enable offline access"
                />
                <span
                  className={clsx(
                    'select-none font-medium text-zinc-900 dark:text-zinc-100',
                    !offlineOffered && 'opacity-60'
                  )}
                >
                  Enable offline access
                </span>
                <span className="select-none text-neutral-500">
                  {offlineOffered
                    ? 'Allows the offline use of secrets.'
                    : 'Not available for an Agent token.'}
                </span>
              </div>
            </>
          )}
        </div>

        {/* After the request, so the decision follows reading it */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-xl border-t border-neutral-500/20 bg-neutral-500/5 px-4 py-3">
          <Button
            type="button"
            variant="danger"
            icon={FaTimes}
            isLoading={working === 'deny'}
            disabled={working === 'approve'}
            onClick={() => void deny()}
          >
            Deny
          </Button>
          <Button
            type="submit"
            variant="success"
            icon={FaCheck}
            isLoading={working === 'approve'}
            disabled={!canApprove || working === 'deny'}
          >
            Approve
          </Button>
        </div>
      </form>
    </div>
  )
}
