import { useEffect, useState } from 'react'
import { getHealth, isCloudHosted } from '@/utils/appConfig'

const GITHUB_REPO = 'phasehq/phase'

export type ConsoleVersion = {
  /** The version this Console runs */
  version: string
  /** The newest release, when it isn't the one running */
  update?: { version: string; url: string }
}

/** A newer release is only looked up when self-hosted: the hosted Console is kept up to date */
export const fetchConsoleVersion = async (): Promise<ConsoleVersion> => {
  const { version } = await getHealth(process.env.NEXT_PUBLIC_BACKEND_API_BASE!)
  if (isCloudHosted()) return { version }

  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=1`)
    const [latest] = res.ok ? await res.json() : []
    if (latest && latest.tag_name !== version)
      return { version, update: { version: latest.tag_name, url: latest.html_url } }
  } catch {
    // An instance that can't reach GitHub still knows its own version
  }
  return { version }
}

// Asked once per page load, however often what shows it is opened
let pending: Promise<ConsoleVersion> | null = null

/** The Console's version: undefined while it loads, null if it can't be read */
export const useConsoleVersion = () => {
  const [info, setInfo] = useState<ConsoleVersion | null | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    pending ??= fetchConsoleVersion()
    pending.then(
      (result) => !cancelled && setInfo(result),
      () => {
        pending = null
        if (!cancelled) setInfo(null)
      }
    )
    return () => {
      cancelled = true
    }
  }, [])

  return info
}
