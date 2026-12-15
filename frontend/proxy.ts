import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'

/**
 * Proxy that protects routes by checking for the Django session cookie.
 * Replaces NextAuth's middleware — the Django session is now the single
 * source of truth for authentication state.
 */
export function proxy(request: NextRequest) {
  const sessionCookie = request.cookies.get('sessionid')

  if (!sessionCookie) {
    const loginUrl = new URL('/login', request.url)
    const pathname = request.nextUrl.pathname

    // Only add callbackUrl for actual deep links, not the root
    if (pathname !== '/') {
      const fullPath = request.nextUrl.search ? `${pathname}${request.nextUrl.search}` : pathname
      loginUrl.searchParams.set('callbackUrl', fullPath)
    }

    return NextResponse.redirect(loginUrl)
  }

  return NextResponse.next()
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api (API routes)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - login (login page)
     * - register (registration page)
     * - lockbox (public lockbox viewer)
     * - webauth/v2 (CLI login approval: the link is after the `#`, which a redirect to
     *   sign-in would lose, so the page loads, keeps it and sends the user to sign in itself)
     */
    '/((?!api|_next/static|_next/image|favicon.ico|favicon.svg|assets|login|signup|register|lockbox|webauth/v2|api/health).*)',
  ],
}
