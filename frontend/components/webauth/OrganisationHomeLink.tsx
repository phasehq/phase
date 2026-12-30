'use client'

import Link from 'next/link'
import { useContext } from 'react'
import { FaArrowRight } from 'react-icons/fa'
import { Button } from '@/components/common/Button'
import { organisationContext } from '@/contexts/organisationContext'
import { useUser } from '@/contexts/userContext'
import { defaultWebAuthOrganisation, organisationSignInBlock } from '@/utils/webAuthV2'

/**
 * The way out of a CLI login's end screen: to the organisation it was answered in, else the one
 * the approval page would open on, else the Console's home page.
 */
export function OrganisationHomeLink({
  lastOrganisationId = null,
}: {
  /** The organisation the user last made a token in, as the backend reports it. */
  lastOrganisationId?: string | null
}) {
  const { activeOrganisation, organisations } = useContext(organisationContext)
  const { user } = useUser()
  const organisation =
    activeOrganisation && organisationSignInBlock(activeOrganisation, user) === null
      ? activeOrganisation
      : defaultWebAuthOrganisation(organisations ?? [], user, lastOrganisationId)

  return (
    <Link href={organisation ? `/${organisation.name}` : '/'}>
      <Button variant="secondary" icon={FaArrowRight} iconPosition="right">
        {organisation ? `Go to ${organisation.name}` : 'Go to Console'}
      </Button>
    </Link>
  )
}
