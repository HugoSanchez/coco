import { createClient as createSupabaseClient, type SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { isMcpEnabledForUser } from '@/lib/db/mcp-audit'
import { MCP_CORS_HEADERS, resolveRequestOrigin } from '@/lib/mcp/oauth-metadata'

export interface McpAuthContext {
	userId: string
	userEmail: string | null
	clientId: string | null
	supabase: SupabaseClient
}

export type McpAuthResult =
	| { ok: true; context: McpAuthContext }
	| { ok: false; response: NextResponse }

export interface AuthenticateMcpDeps {
	createScopedClient?: (accessToken: string) => SupabaseClient
	checkMcpEnabled?: (userId: string, supabase: SupabaseClient) => Promise<boolean>
}

/**
 * Extracts `Authorization: Bearer <token>` from an incoming HTTP request.
 */
export function extractBearerToken(request: Request): string | null {
	const header = request.headers.get('authorization') || request.headers.get('Authorization')
	if (!header) return null
	const match = header.match(/^Bearer\s+(.+)$/i)
	if (!match) return null
	const token = match[1].trim()
	return token.length > 0 ? token : null
}

/**
 * Best-effort decode of a JWT payload to extract the OAuth `client_id` claim
 * for audit logging (signature verification is always performed by Supabase Auth).
 */
export function extractClientIdFromJwt(token: string): string | null {
	try {
		const parts = token.split('.')
		if (parts.length !== 3) return null
		const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/')
		const json = Buffer.from(padded, 'base64').toString('utf8')
		const payload = JSON.parse(json)
		if (typeof payload?.client_id === 'string' && payload.client_id.trim()) {
			return payload.client_id.trim()
		}
		if (typeof payload?.azp === 'string' && payload.azp.trim()) {
			return payload.azp.trim()
		}
		return null
	} catch {
		return null
	}
}

/**
 * Creates a stateless, RLS-scoped Supabase client authenticated as the OAuth Bearer token's user.
 */
export function createBearerSupabaseClient(accessToken: string): SupabaseClient {
	const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
	const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
	if (!supabaseUrl || !supabaseAnonKey) {
		throw new Error('Supabase environment variables are not configured')
	}

	return createSupabaseClient(supabaseUrl, supabaseAnonKey, {
		global: {
			headers: {
				Authorization: `Bearer ${accessToken}`
			}
		},
		auth: {
			persistSession: false,
			autoRefreshToken: false,
			detectSessionInUrl: false
		}
	})
}

function buildUnauthorizedResponse(request: Request, errorDescription: string): NextResponse {
	const origin = resolveRequestOrigin(request)
	const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource`
	const wwwAuthenticate = `Bearer realm="coco-mcp", resource_metadata="${resourceMetadataUrl}", error="invalid_token", error_description="${errorDescription.replace(/"/g, "'")}"`

	return NextResponse.json(
		{
			error: 'unauthorized',
			error_description: errorDescription
		},
		{
			status: 401,
			headers: {
				...MCP_CORS_HEADERS,
				'WWW-Authenticate': wwwAuthenticate
			}
		}
	)
}

/**
 * Authenticates an incoming MCP HTTP request using a Supabase OAuth 2.1 Bearer JWT,
 * verifies the token with Supabase Auth, and checks the practitioner's `mcp_enabled` toggle.
 */
export async function authenticateMcpRequest(
	request: Request,
	deps?: AuthenticateMcpDeps
): Promise<McpAuthResult> {
	const token = extractBearerToken(request)
	if (!token) {
		return {
			ok: false,
			response: buildUnauthorizedResponse(request, 'Missing Bearer access token')
		}
	}

	let supabase: SupabaseClient
	try {
		supabase = deps?.createScopedClient ? deps.createScopedClient(token) : createBearerSupabaseClient(token)
	} catch (err) {
		return {
			ok: false,
			response: NextResponse.json(
				{ error: 'server_error', error_description: err instanceof Error ? err.message : 'Auth config error' },
				{ status: 500, headers: MCP_CORS_HEADERS }
			)
		}
	}

	const {
		data: { user },
		error: authError
	} = await supabase.auth.getUser(token)

	if (authError || !user) {
		return {
			ok: false,
			response: buildUnauthorizedResponse(request, 'Invalid or expired access token')
		}
	}

	const checkEnabled = deps?.checkMcpEnabled ?? isMcpEnabledForUser
	let mcpEnabled = true
	try {
		mcpEnabled = await checkEnabled(user.id, supabase)
	} catch (err) {
		console.warn('[mcp-auth] Failed to check mcp_enabled flag:', err)
	}

	if (!mcpEnabled) {
		return {
			ok: false,
			response: NextResponse.json(
				{
					error: 'mcp_disabled',
					error_description:
						'External AI assistant access is disabled for this Coco account. Re-enable it in Settings -> Asistentes IA.'
				},
				{ status: 403, headers: MCP_CORS_HEADERS }
			)
		}
	}

	return {
		ok: true,
		context: {
			userId: user.id,
			userEmail: user.email ?? null,
			clientId: extractClientIdFromJwt(token),
			supabase
		}
	}
}
