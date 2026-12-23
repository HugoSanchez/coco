import test from 'node:test'
import assert from 'node:assert/strict'
import type { SupabaseClient } from '@supabase/supabase-js'
import { sanitizeRedirectPath, buildAuthCallbackUrl } from '@/lib/auth/redirect'
import { buildProtectedResourceMetadata } from '@/lib/mcp/oauth-metadata'
import { authenticateMcpRequest, extractClientIdFromJwt, type McpAuthContext } from '@/lib/mcp/auth'
import { handleMcpHttpRequest } from '@/lib/mcp/server'
import { BookingServiceError } from '@/lib/bookings/errors'
import { CalendarDisconnectedError } from '@/lib/calendar/connection-status'

const MCP_HEADERS = {
	'Content-Type': 'application/json',
	Accept: 'application/json, text/event-stream'
}

function makeFakeJwt(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
	const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
	return `${header}.${body}.sig`
}

test('sanitizeRedirectPath allows relative paths and blocks open redirects', () => {
	assert.equal(
		sanitizeRedirectPath('/oauth/consent?authorization_id=abc-123'),
		'/oauth/consent?authorization_id=abc-123'
	)
	assert.equal(sanitizeRedirectPath('https://evil.com/phish'), null)
	assert.equal(sanitizeRedirectPath('//evil.com/phish'), null)
	assert.equal(sanitizeRedirectPath('/\\evil.com'), null)
	assert.equal(sanitizeRedirectPath(''), null)

	assert.equal(
		buildAuthCallbackUrl('https://coco.app', '/oauth/consent?authorization_id=1'),
		'https://coco.app/api/auth/callback?redirectTo=%2Foauth%2Fconsent%3Fauthorization_id%3D1'
	)
	assert.equal(
		buildAuthCallbackUrl('https://coco.app', 'https://evil.com'),
		'https://coco.app/api/auth/callback'
	)
})

test('buildProtectedResourceMetadata returns RFC 9728 metadata pointing to Supabase Auth', () => {
	const prev = process.env.NEXT_PUBLIC_SUPABASE_URL
	process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co'
	try {
		const req = new Request('https://app.coco.es/.well-known/oauth-protected-resource')
		const meta = buildProtectedResourceMetadata(req)
		assert.equal(meta.resource, 'https://app.coco.es/api/mcp')
		assert.deepEqual(meta.authorization_servers, ['https://example.supabase.co/auth/v1'])
		assert.deepEqual(meta.bearer_methods_supported, ['header'])
	} finally {
		if (prev === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL
		else process.env.NEXT_PUBLIC_SUPABASE_URL = prev
	}
})

test('authenticateMcpRequest returns 401 with WWW-Authenticate when Bearer token is missing or invalid', async () => {
	const missingReq = new Request('https://app.coco.es/api/mcp', { method: 'POST' })
	const missingRes = await authenticateMcpRequest(missingReq)
	assert.equal(missingRes.ok, false)
	if (!missingRes.ok) {
		assert.equal(missingRes.response.status, 401)
		const wwwAuth = missingRes.response.headers.get('www-authenticate') || ''
		assert.ok(wwwAuth.includes('resource_metadata="https://app.coco.es/.well-known/oauth-protected-resource"'))
	}

	const invalidReq = new Request('https://app.coco.es/api/mcp', {
		method: 'POST',
		headers: { Authorization: 'Bearer bad-token' }
	})
	const invalidRes = await authenticateMcpRequest(invalidReq, {
		createScopedClient: () =>
			({
				auth: {
					getUser: async () => ({ data: { user: null }, error: { message: 'Invalid JWT' } })
				}
			}) as unknown as SupabaseClient
	})
	assert.equal(invalidRes.ok, false)
	if (!invalidRes.ok) {
		assert.equal(invalidRes.response.status, 401)
	}
})

test('authenticateMcpRequest enforces mcp_enabled kill switch and extracts JWT client_id', async () => {
	const jwt = makeFakeJwt({ sub: 'user-1', client_id: 'chatgpt-client-id' })
	assert.equal(extractClientIdFromJwt(jwt), 'chatgpt-client-id')

	const req = new Request('https://app.coco.es/api/mcp', {
		method: 'POST',
		headers: { Authorization: `Bearer ${jwt}` }
	})

	const fakeClient = {
		auth: {
			getUser: async () => ({ data: { user: { id: 'user-1', email: 'doc@coco.es' } }, error: null })
		}
	} as unknown as SupabaseClient

	const disabledRes = await authenticateMcpRequest(req, {
		createScopedClient: () => fakeClient,
		checkMcpEnabled: async () => false
	})
	assert.equal(disabledRes.ok, false)
	if (!disabledRes.ok) {
		assert.equal(disabledRes.response.status, 403)
	}

	const okRes = await authenticateMcpRequest(req, {
		createScopedClient: () => fakeClient,
		checkMcpEnabled: async () => true
	})
	assert.equal(okRes.ok, true)
	if (okRes.ok) {
		assert.equal(okRes.context.userId, 'user-1')
		assert.equal(okRes.context.userEmail, 'doc@coco.es')
		assert.equal(okRes.context.clientId, 'chatgpt-client-id')
	}
})

test('MCP Streamable HTTP server initializes, lists tools, redacts client PII, and audits blocked/dryRun calls', async () => {
	const auditEntries: any[] = []
	const ctx: McpAuthContext = {
		userId: 'user-1',
		userEmail: 'doc@coco.es',
		clientId: 'claude-desktop',
		supabase: {} as SupabaseClient
	}

	const deps = {
		recordAuditLog: async (entry: any) => {
			auditEntries.push(entry)
		},
		getClientsForUser: async () =>
			[
				{
					id: 'c-1',
					name: 'Maria',
					last_name: 'Lopez',
					email: 'maria@example.com',
					phone: '+34600111222',
					national_id: '12345678Z',
					address: 'Calle Secreta 42',
					description: 'Private clinical note',
					default_booking_mode: 'online',
					created_at: '2026-01-01T00:00:00Z'
				}
			] as any,
		cancelBookingAction: async ({ allowRefund }: any) => {
			if (!allowRefund) {
				throw new BookingServiceError('REFUND_REQUIRED', 'Booking has paid bill; set allowRefund=true')
			}
			throw new Error('Should not be called with allowRefund=true')
		},
		markBookingUnpaidAction: async ({ bookingId, dryRun }: any) => ({
			success: true as const,
			dryRun: Boolean(dryRun),
			alreadyUnpaid: false,
			message: 'Preview: credit note will be issued',
			booking: { id: bookingId },
			bill: { id: 'bill-1', amount: 65, currency: 'EUR', status: 'paid' } as any,
			willIssueCreditNote: true,
			rectifiedInvoiceId: 'inv-1',
			rectifiedInvoiceNumber: '2026-12-9'
		}),
		getUserDefaultBillingSettings: async () => null,
		computeMonthlySlots: async () => {
			throw new CalendarDisconnectedError('Calendar tokens not found')
		}
	}

	// 1. initialize
	const initResp = await handleMcpHttpRequest(
		new Request('https://app.coco.es/api/mcp', {
			method: 'POST',
			headers: MCP_HEADERS,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-03-26',
					capabilities: {},
					clientInfo: { name: 'test-client', version: '1.0.0' }
				}
			})
		}),
		ctx,
		deps
	)
	assert.equal(initResp.status, 200)
	const initJson = await initResp.json()
	assert.equal(initJson.result.serverInfo.name, 'coco-scheduling')
	assert.equal(initJson.result.serverInfo.title, 'Coco')
	assert.equal(initJson.result.serverInfo.icons?.[0]?.src, 'https://app.coco.es/coco-logo-small.png')

	// 2. tools/list
	const listResp = await handleMcpHttpRequest(
		new Request('https://app.coco.es/api/mcp', {
			method: 'POST',
			headers: MCP_HEADERS,
			body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
		}),
		ctx,
		deps
	)
	const listJson = await listResp.json()
	const toolNames = listJson.result.tools.map((t: any) => t.name)
	assert.ok(toolNames.includes('list_bookings'))
	assert.ok(toolNames.includes('list_unpaid_bookings'))
	assert.ok(toolNames.includes('create_booking'))
	assert.ok(toolNames.includes('mark_booking_unpaid'))
	assert.ok(toolNames.includes('batch_cancel_bookings'))
	assert.ok(toolNames.includes('batch_mark_bookings_unpaid'))

	// 3. tools/call list_clients strips sensitive PII by default
	const clientsResp = await handleMcpHttpRequest(
		new Request('https://app.coco.es/api/mcp', {
			method: 'POST',
			headers: MCP_HEADERS,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: { name: 'list_clients', arguments: {} }
			})
		}),
		ctx,
		deps
	)
	const clientsJson = await clientsResp.json()
	const parsedClients = JSON.parse(clientsJson.result.content[0].text)
	assert.equal(parsedClients.clients[0].name, 'Maria')
	assert.equal(parsedClients.clients[0].national_id, undefined)
	assert.equal(parsedClients.clients[0].address, undefined)
	assert.equal(parsedClients.clients[0].description, undefined)

	// 4. tools/call cancel_booking defaults allowRefund=false and logs blocked status
	const cancelResp = await handleMcpHttpRequest(
		new Request('https://app.coco.es/api/mcp', {
			method: 'POST',
			headers: MCP_HEADERS,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 4,
				method: 'tools/call',
				params: { name: 'cancel_booking', arguments: { bookingId: 'b-paid' } }
			})
		}),
		ctx,
		deps
	)
	const cancelJson = await cancelResp.json()
	assert.equal(cancelJson.result.isError, true)
	const cancelErr = JSON.parse(cancelJson.result.content[0].text)
	assert.equal(cancelErr.code, 'REFUND_REQUIRED')
	assert.equal(auditEntries.at(-1).status, 'blocked')
	assert.equal(auditEntries.at(-1).errorCode, 'REFUND_REQUIRED')

	// 5. tools/call mark_booking_unpaid dryRun=true previews credit note and logs dryRun
	const unpaidResp = await handleMcpHttpRequest(
		new Request('https://app.coco.es/api/mcp', {
			method: 'POST',
			headers: MCP_HEADERS,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 5,
				method: 'tools/call',
				params: { name: 'mark_booking_unpaid', arguments: { bookingId: 'b-manual', dryRun: true } }
			})
		}),
		ctx,
		deps
	)
	const unpaidJson = await unpaidResp.json()
	assert.equal(unpaidJson.result.isError, false)
	const unpaidPayload = JSON.parse(unpaidJson.result.content[0].text)
	assert.equal(unpaidPayload.willIssueCreditNote, true)
	assert.equal(unpaidPayload.rectifiedInvoiceNumber, '2026-12-9')
	assert.equal(auditEntries.at(-1).dryRun, true)
	assert.equal(auditEntries.at(-1).toolName, 'mark_booking_unpaid')

	// 6. tools/call get_available_slots maps CalendarDisconnectedError to actionable INVALID_STATE
	const slotsResp = await handleMcpHttpRequest(
		new Request('https://app.coco.es/api/mcp', {
			method: 'POST',
			headers: MCP_HEADERS,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 6,
				method: 'tools/call',
				params: { name: 'get_available_slots', arguments: { month: '2027-01' } }
			})
		}),
		ctx,
		deps
	)
	const slotsJson = await slotsResp.json()
	assert.equal(slotsJson.result.isError, true)
	const slotsErr = JSON.parse(slotsJson.result.content[0].text)
	assert.equal(slotsErr.code, 'INVALID_STATE')
	assert.ok(slotsErr.message.includes('Google Calendar'))
})
