import { createClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import { captureEvent } from '@/lib/posthog/server'
import { cookies } from 'next/headers'
import { sanitizeRedirectPath } from '@/lib/auth/redirect'
import { resolveRequestOrigin } from '@/lib/mcp/oauth-metadata'

// Force dynamic rendering since this route uses cookies for authentication
export const dynamic = 'force-dynamic'

// GET /api/auth/callback
// This route is being called by Supabase AUTH during the authentication flow.
// It exchanges the authorization code for a session token and redirects to the dashboard.

export async function GET(request: Request) {
	const requestUrl = new URL(request.url)
	const origin = resolveRequestOrigin(request)
	const code = requestUrl.searchParams.get('code')
	const redirectTo = sanitizeRedirectPath(requestUrl.searchParams.get('redirectTo'))

	// Default redirect logic (always honor explicit safe redirectTo even on duplicate callback hits)
	let finalRedirect = new URL(redirectTo || '/onboarding', origin)

	if (code) {
		const supabase = createClient()
		const { data } = await supabase.auth.exchangeCodeForSession(code)

		if (data?.user) {
			// Capture auth analytics (signup vs signin) using reusable helper
			try {
				const user = data.user
				const isNewSignup = Date.now() - new Date(user.created_at).getTime() < 10 * 60 * 1000 // 10 minutes heuristic
				const c = cookies()
				const utm = {
					utm_source: c.get('utm_source')?.value,
					utm_medium: c.get('utm_medium')?.value,
					utm_campaign: c.get('utm_campaign')?.value,
					utm_term: c.get('utm_term')?.value,
					utm_content: c.get('utm_content')?.value
				}
				await captureEvent({
					userId: user.id,
					userEmail: user.email,
					event: isNewSignup ? 'user_signed_up' : 'user_logged_in',
					properties: { source: redirectTo || 'auth_callback', ...utm }
				})
			} catch (_) {
				// Swallow analytics errors; do not block auth flow
			}

			// If there's a specific redirect from middleware/OAuth consent, use it
			if (redirectTo) {
				finalRedirect = new URL(redirectTo, origin)
			} else {
				// Check if the user has any clients, which indicates they are onboarded.
				const { count } = await supabase
					.from('clients')
					.select('id', { count: 'exact', head: true })
					.eq('user_id', data.user.id)

				// If they have clients (count > 0), redirect to dashboard.
				if (count && count > 0) {
					finalRedirect = new URL('/dashboard', origin)
				}
			}
		}
	}

	// URL to redirect to after sign in process completes
	return NextResponse.redirect(finalRedirect)
}
