/**
 * Validates that a post-login redirect target is a safe relative path within Coco.
 * Prevents open redirects (e.g. `https://evil.com`, `//evil.com`, `/\evil.com`).
 */
export function sanitizeRedirectPath(raw: string | null | undefined): string | null {
	if (!raw || typeof raw !== 'string') return null
	const trimmed = raw.trim()
	if (!trimmed.startsWith('/')) return null
	if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return null
	if (/[\r\n\0]/.test(trimmed)) return null
	return trimmed
}

/**
 * Builds the Supabase `/api/auth/callback` redirect URL, preserving a safe
 * relative `redirectTo` path when provided.
 */
export function buildAuthCallbackUrl(origin: string, redirectTo?: string | null): string {
	const safeRedirect = sanitizeRedirectPath(redirectTo)
	const callbackUrl = new URL('/api/auth/callback', origin)
	if (safeRedirect) {
		callbackUrl.searchParams.set('redirectTo', safeRedirect)
	}
	return callbackUrl.toString()
}
