'use client'

import { useContext } from 'react'
import { organisationContext } from '@/contexts/organisationContext'
import { TransferOwnershipSection } from './TransferOwnershipSection'
import { DeleteOrganisationSection } from './DeleteOrganisationSection'

export const OrganisationDangerZone = () => {
  const { activeOrganisation: organisation } = useContext(organisationContext)

  const isOwner = organisation?.role?.name?.toLowerCase() === 'owner'

  if (!isOwner) return null

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-red-500">Danger Zone</h3>
        <p className="mt-0.5 text-xs text-neutral-500">
          Proceed with caution. These actions may have unintended consequences.
        </p>
      </div>

      <TransferOwnershipSection />
      <DeleteOrganisationSection />
    </div>
  )
}
