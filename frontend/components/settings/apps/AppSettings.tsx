import { useContext, useEffect } from 'react'
import { organisationContext } from '@/contexts/organisationContext'
import { TagManager } from '@/components/settings/tags/TagManager'

/** Organisation-wide settings for apps, their environments and secrets: one section after another */
export const AppSettings = () => {
  const { activeOrganisation: organisation } = useContext(organisationContext)

  // The sections render after the page loads, so a link to one (#tags) is followed here
  useEffect(() => {
    const sectionId = window.location.hash.slice(1)
    if (sectionId) document.getElementById(sectionId)?.scrollIntoView()
  }, [])

  if (!organisation) return null

  return (
    <div className="space-y-6 py-4">
      <div className="space-y-0.5">
        <h2 className="text-base font-semibold">Apps</h2>
        <p className="text-sm text-neutral-500">
          Settings for the apps of {organisation.name}, and their environments and secrets.
        </p>
      </div>
      <div className="space-y-10">
        <TagManager />
      </div>
    </div>
  )
}
