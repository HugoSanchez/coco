import { NextResponse } from 'next/server'

/**
 * Resolves the canonical HTTPS/HTTP origin for the current request,
 * preferring reverse-proxy headers (Vercel) and falling back to NEXT_PUBLIC_BASE_URL.
 */
export function resolveRequestOrigin(request: Request): string {
	const forwardedHost = request.headers.get('x-forwarded-host')
	const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
	if (forwardedHost) {
		const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(forwardedHost)
		const proto = isLocal ? forwardedProto || 'http' : 'https'
		return `${proto}://${forwardedHost}`.replace(/\/+$/, '')
	}

	try {
		const url = new URL(request.url)
		if (url.origin && url.origin !== 'null') {
			const isLocal = /^(localhost|127\.0\.0\.1)$/i.test(url.hostname)
			const proto = isLocal ? forwardedProto || url.protocol.replace(/:$/, '') : 'https'
			return `${proto}://${url.host}`.replace(/\/+$/, '')
		}
	} catch {
		// Fall through to env
	}

	return (process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
}

/**
 * Resolves the Supabase Auth OAuth 2.1 Authorization Server issuer URL.
 */
export function getSupabaseAuthorizationServerUrl(): string {
	const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '')
	if (!supabaseUrl) {
		throw new Error('NEXT_PUBLIC_SUPABASE_URL is not configured')
	}
	return `${supabaseUrl}/auth/v1`
}

export const MCP_CORS_HEADERS: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
	'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version',
	'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id'
}

/**
 * Builds RFC 9728 OAuth 2.0 Protected Resource Metadata for `/api/mcp`.
 */
export function buildProtectedResourceMetadata(request: Request) {
	const origin = resolveRequestOrigin(request)
	return {
		resource: `${origin}/api/mcp`,
		resource_name: 'Coco Scheduling MCP',
		authorization_servers: [getSupabaseAuthorizationServerUrl()],
		bearer_methods_supported: ['header'],
		scopes_supported: ['openid', 'email', 'profile', 'offline_access']
	}
}

export function createProtectedResourceMetadataResponse(request: Request) {
	try {
		const metadata = buildProtectedResourceMetadata(request)
		return NextResponse.json(metadata, {
			status: 200,
			headers: {
				...MCP_CORS_HEADERS,
				'Cache-Control': 'public, max-age=300'
			}
		})
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : 'OAuth metadata unavailable' },
			{ status: 500, headers: MCP_CORS_HEADERS }
		)
	}
}
