import posthog from 'posthog-js'

// `/webauth/v2/<request id>/<link key>`, plain or URL-encoded, cut back to `/webauth/v2`
const SLASH = '(?:/|%(?:25)*2F)'
const CLI_LOGIN_LINK = new RegExp(`(${SLASH}webauth${SLASH}v2)${SLASH}[^?&#\\s"']*`, 'gi')

export const withoutCliLoginLink = (text: string) => text.replace(CLI_LOGIN_LINK, '$1')

const withoutCliLoginLinks = (value: unknown): unknown => {
  if (typeof value === 'string') return withoutCliLoginLink(value)
  if (Array.isArray(value)) return value.map(withoutCliLoginLinks)
  if (value && typeof value === 'object') {
    const fields = value as Record<string, unknown>
    for (const key of Object.keys(fields)) fields[key] = withoutCliLoginLinks(fields[key])
  }
  return value
}

export function initializePostHog() {
  if (
    typeof window !== 'undefined' &&
    !process.env.NEXT_PUBLIC_POSTHOG_KEY?.startsWith('BAKED_') &&
    !process.env.NEXT_PUBLIC_POSTHOG_HOST?.startsWith('BAKED_')
  ) {
    posthog.init(process.env.NEXT_PUBLIC_POSTHOG_KEY!, {
      api_host: process.env.NEXT_PUBLIC_POSTHOG_HOST || 'https://us.i.posthog.com',
      capture_pageview: 'history_change',
      capture_pageleave: true,
      disable_capture_url_hashes: true,
      person_profiles: 'always',
      before_send: (event) => {
        if (event && event.event !== '$snapshot') {
          try {
            withoutCliLoginLinks(event.properties)
            withoutCliLoginLinks(event.$set)
            withoutCliLoginLinks(event.$set_once)
          } catch {
            return null
          }
        }
        return event
      },
      // Use the bundled recorder rather than fetching it from the api host at
      // runtime, and start recording once it has loaded.
      disable_session_recording: true,
      loaded: () => {
        import('posthog-js/dist/posthog-recorder')
          .catch(() => {})
          .then(() => posthog.startSessionRecording())
      },
      session_recording: {
        maskInputOptions: {
          password: true, // Mask password inputs
        },
        // Pinned client-side: bodies carry TOTP secrets, recovery codes and tokens.
        recordBody: false,
        recordHeaders: false,
        maskCapturedNetworkRequestFn: (request) => ({
          ...request,
          name: request.name && withoutCliLoginLink(request.name),
        }),
      },
    })
  }
}
