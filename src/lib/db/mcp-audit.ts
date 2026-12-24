import { createLazyClient as createSupabaseClient } from '@/lib/supabase/client'
import type { SupabaseClient } from '@supabase/supabase-js'

const supabase = createSupabaseClient()

export interface McpAuditLogEntry {
	id: string
	user_id: string
	tool_name: string
	client_id: string | null
	dry_run: boolean
	target_ids: string[]
	status: 'success' | 'error' | 'blocked'
	error_code: string | null
	summary: string | null
	duration_ms: number | null
	created_at: string
}

export interface CreateMcpAuditLogInput {
	userId: string
	toolName: string
	clientId?: string | null
	dryRun?: boolean
	targetIds?: string[]
	status: 'success' | 'error' | 'blocked'
	errorCode?: string | null
	summary?: string | null
	durationMs?: number | null
}

/**
 * Records an MCP tool invocation in `mcp_audit_logs` (best-effort; never throws
 * so audit failures don't break completed user mutations or pre-migration environments).
 */
export async function recordMcpAuditLog(
	input: CreateMcpAuditLogInput,
	supabaseClient?: SupabaseClient
): Promise<void> {
	try {
		const client = supabaseClient || supabase
		const { error } = await client.from('mcp_audit_logs').insert([
			{
				user_id: input.userId,
				tool_name: input.toolName,
				client_id: input.clientId ?? null,
				dry_run: Boolean(input.dryRun),
				target_ids: input.targetIds ?? [],
				status: input.status,
				error_code: input.errorCode ?? null,
				summary: input.summary ?? null,
				duration_ms: input.durationMs ?? null
			}
		])
		if (error) {
			console.warn('[mcp-audit] failed to write audit log:', error.message)
		}
	} catch (err) {
		console.warn('[mcp-audit] unexpected error writing audit log:', err)
	}
}

/**
 * Reads recent MCP audit logs for a practitioner.
 */
export async function getRecentMcpAuditLogs(
	userId: string,
	limit = 25,
	supabaseClient?: SupabaseClient
): Promise<McpAuditLogEntry[]> {
	const client = supabaseClient || supabase
	const { data, error } = await client
		.from('mcp_audit_logs')
		.select('*')
		.eq('user_id', userId)
		.order('created_at', { ascending: false })
		.limit(limit)

	if (error) {
		// Gracefully return empty if migration hasn't been applied yet
		if ((error as any).code === '42P01') return []
		throw error
	}
	return (data || []) as McpAuditLogEntry[]
}

/**
 * Checks whether MCP access is enabled for a practitioner.
 * Defaults to true if the `mcp_enabled` column is not yet populated.
 */
export async function isMcpEnabledForUser(
	userId: string,
	supabaseClient?: SupabaseClient
): Promise<boolean> {
	const client = supabaseClient || supabase
	const { data, error } = await client
		.from('profiles')
		.select('mcp_enabled')
		.eq('id', userId)
		.single()

	if (error) {
		// If column doesn't exist yet before migration or row not found, fail open only for missing column
		if ((error as any).code === '42703') return true
		throw error
	}
	return (data as any)?.mcp_enabled !== false
}

/**
 * Updates the practitioner's `mcp_enabled` toggle.
 */
export async function setMcpEnabledForUser(
	userId: string,
	enabled: boolean,
	supabaseClient?: SupabaseClient
): Promise<void> {
	const client = supabaseClient || supabase
	const { error } = await client
		.from('profiles')
		.update({ mcp_enabled: enabled })
		.eq('id', userId)
	if (error) throw error
}
