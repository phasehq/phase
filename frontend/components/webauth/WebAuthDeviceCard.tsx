'use client'

import { ReactNode, useEffect, useState } from 'react'
import { FaDesktop, FaLaptop, FaServer, FaTerminal } from 'react-icons/fa'
import type { IconType } from 'react-icons'
import { WebAuthSessionType } from '@/apollo/graphql'
import { Alert } from '@/components/common/Alert'
import { AgentBadge } from '@/components/agents/AgentUI'
import { deviceKeyKindLabel } from '@/utils/tokens'
import {
  verificationCode,
  webAuthDeviceFacts,
  webAuthDeviceFlags,
  webAuthDeviceLine,
  webAuthDeviceName,
} from '@/utils/webAuthV2'

/** The code derived from the key in the link, for the user to compare with their terminal. */
export function WebAuthVerificationCode({ publicKey }: { publicKey: string }) {
  const [code, setCode] = useState('')

  useEffect(() => {
    let current = true
    verificationCode(publicKey)
      .then((value) => {
        if (current) setCode(value)
      })
      .catch(() => {})
    return () => {
      current = false
    }
  }, [publicKey])

  return (
    <section
      aria-label="Verification code"
      className="space-y-2 border-b border-neutral-500/20 px-4 py-6 text-center"
    >
      <h2 className="text-xs text-neutral-500">Verification code</h2>
      <div
        data-testid="webauth-verification-code"
        className="font-mono text-4xl font-semibold tracking-widest text-zinc-900 dark:text-zinc-100 sm:text-5xl"
      >
        {code || '····-····'}
      </div>
      <p className="text-sm text-neutral-500">Check it matches your terminal.</p>
    </section>
  )
}

const KIND_ICONS: Record<string, IconType> = {
  laptop: FaLaptop,
  desktop: FaDesktop,
  server: FaServer,
  vm: FaServer,
  container: FaServer,
}

/**
 * The machine the CLI says it is running on. Shown to be recognised, not as proof. `children`
 * is what can be decided about this device, such as pinning the token to it.
 */
export function WebAuthDevice({
  session,
  children,
}: {
  session: WebAuthSessionType
  children?: ReactNode
}) {
  const Icon = KIND_ICONS[session.client?.kind ?? ''] ?? FaTerminal
  const line = webAuthDeviceLine(session)
  const facts = webAuthDeviceFacts(session)
  const flags = webAuthDeviceFlags(session)

  return (
    <section aria-label="Device" className="space-y-4 border-b border-neutral-500/20 px-4 py-4">
      <div className="flex min-w-0 items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-neutral-500/10">
          <Icon aria-hidden="true" className="size-5 text-neutral-500" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 break-words font-semibold">{webAuthDeviceName(session)}</h2>
            {session.device && (
              <AgentBadge tone={session.device.keyKind === 'secure_enclave' ? 'green' : 'neutral'}>
                {deviceKeyKindLabel(session.device.keyKind)}
              </AgentBadge>
            )}
            {flags.map((flag) => (
              <AgentBadge key={flag} tone="amber">
                {flag}
              </AgentBadge>
            ))}
          </div>
          {line && <p className="mt-1 break-words text-xs text-neutral-500">{line}</p>}
        </div>
      </div>

      {facts.length > 0 && (
        <dl className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
          {facts.map((fact) => (
            <div key={fact.label} className="min-w-0">
              <dt className="text-neutral-500">{fact.label}</dt>
              <dd className="mt-1 break-words font-medium">{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {session.sameAddress === false && (
        <Alert variant="warning" icon size="sm">
          <span className="text-xs">
            This request came from a different network than this browser. Approve it only if you
            started it.
          </span>
        </Alert>
      )}

      {children}
    </section>
  )
}
