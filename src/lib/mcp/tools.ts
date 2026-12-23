import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { McpAuthContext } from '@/lib/mcp/auth'
import {
	getBookingById,
	getBookingsWithBills,
	type BookingFilterOptions
} from '@/lib/db/bookings'
import { getBillsForBooking, getBillsWithBookings } from '@/lib/db/bills'
import { getClientsForUser } from '@/lib/db/clients'
import { getUserDefaultBillingSettings } from '@/lib/db/billing-settings'
import {
	getRevenueStats,
	getBookingStats,
	getPendingBookingStats,
	getActiveClientsStats,
	formatCurrency
} from '@/lib/db/dashboard-stats'
import { computeMonthlySlots } from '@/lib/calendar/availability-orchestration'
import { CalendarDisconnectedError } from '@/lib/calendar/connection-status'
import { resolveBookingBillingDefaults } from '@/lib/bookings/billing-resolver'
import { orchestrateBookingCreation } from '@/lib/bookings/booking-orchestration-service'
import {
	cancelBookingAction,
	rescheduleBookingAction,
	confirmBookingAction,
	markBookingPaidAction,
	markBookingUnpaidAction,
	refundBookingAction,
	archiveBookingAction,
	unarchiveBookingAction
} from '@/lib/bookings/booking-actions-service'
import {
	batchCancelBookingsAction,
	batchMarkBookingsPaidAction,
	batchMarkBookingsUnpaidAction
} from '@/lib/bookings/batch-actions-service'
import { BookingServiceError, isBookingServiceError } from '@/lib/bookings/errors'
import { recordMcpAuditLog } from '@/lib/db/mcp-audit'

export interface McpToolsDeps {
	getBookingById?: typeof getBookingById
	getBookingsWithBills?: typeof getBookingsWithBills
	getBillsForBooking?: typeof getBillsForBooking
	getBillsWithBookings?: typeof getBillsWithBookings
	getClientsForUser?: typeof getClientsForUser
	getUserDefaultBillingSettings?: typeof getUserDefaultBillingSettings
	computeMonthlySlots?: typeof computeMonthlySlots
	getRevenueStats?: typeof getRevenueStats
	getBookingStats?: typeof getBookingStats
	getPendingBookingStats?: typeof getPendingBookingStats
	getActiveClientsStats?: typeof getActiveClientsStats
	resolveBookingBillingDefaults?: typeof resolveBookingBillingDefaults
	orchestrateBookingCreation?: typeof orchestrateBookingCreation
	cancelBookingAction?: typeof cancelBookingAction
	rescheduleBookingAction?: typeof rescheduleBookingAction
	confirmBookingAction?: typeof confirmBookingAction
	markBookingPaidAction?: typeof markBookingPaidAction
	markBookingUnpaidAction?: typeof markBookingUnpaidAction
	refundBookingAction?: typeof refundBookingAction
	archiveBookingAction?: typeof archiveBookingAction
	unarchiveBookingAction?: typeof unarchiveBookingAction
	batchCancelBookingsAction?: typeof batchCancelBookingsAction
	batchMarkBookingsPaidAction?: typeof batchMarkBookingsPaidAction
	batchMarkBookingsUnpaidAction?: typeof batchMarkBookingsUnpaidAction
	recordAuditLog?: typeof recordMcpAuditLog
}

/**
 * Strips sensitive PII (`national_id`, `address`, `date_of_birth`, etc.)
 * from client objects unless explicitly requested by the caller.
 */
export function sanitizeClientRecord(client: any, includeSensitiveDetails = false) {
	if (!client) return null
	const base = {
		id: client.id,
		name: client.name,
		last_name: client.last_name ?? null,
		email: client.email,
		default_booking_mode: client.default_booking_mode ?? null,
		created_at: client.created_at ?? null
	}
	if (!includeSensitiveDetails) {
		return base
	}
	return {
		...base,
		phone: client.phone ?? null,
		national_id: client.national_id ?? null,
		address: client.address ?? null,
		description: client.description ?? null
	}
}

function sanitizeBookingRecord(booking: any) {
	const billRaw = Array.isArray(booking.bill) ? booking.bill[0] : booking.bill
	return {
		id: booking.id,
		client_id: booking.client_id,
		start_time: booking.start_time,
		end_time: booking.end_time,
		status: booking.status,
		mode: booking.mode ?? null,
		location_text: booking.location_text ?? null,
		consultation_type: booking.consultation_type ?? null,
		series_id: booking.series_id ?? null,
		archived_at: booking.archived_at ?? null,
		notes: booking.notes ?? null,
		client: booking.client
			? {
					id: booking.client.id,
					name: booking.client.name,
					last_name: booking.client.last_name ?? null,
					email: booking.client.email
				}
			: null,
		bill: billRaw
			? {
					id: billRaw.id,
					amount: Number(billRaw.amount ?? 0),
					currency: billRaw.currency ?? 'EUR',
					status: billRaw.status,
					paid_at: billRaw.paid_at ?? null,
					sent_at: billRaw.sent_at ?? null
				}
			: null
	}
}

function jsonToolResult(payload: unknown, isError = false) {
	return {
		isError,
		content: [
			{
				type: 'text' as const,
				text: JSON.stringify(payload, null, 2)
			}
		]
	}
}

/**
 * Registers all Coco Scheduling MCP tools on an McpServer instance scoped to a single practitioner.
 */
export function registerCocoMcpTools(server: McpServer, ctx: McpAuthContext, overrides?: McpToolsDeps) {
	const deps = {
		getBookingById: overrides?.getBookingById ?? getBookingById,
		getBookingsWithBills: overrides?.getBookingsWithBills ?? getBookingsWithBills,
		getBillsForBooking: overrides?.getBillsForBooking ?? getBillsForBooking,
		getBillsWithBookings: overrides?.getBillsWithBookings ?? getBillsWithBookings,
		getClientsForUser: overrides?.getClientsForUser ?? getClientsForUser,
		getUserDefaultBillingSettings: overrides?.getUserDefaultBillingSettings ?? getUserDefaultBillingSettings,
		computeMonthlySlots: overrides?.computeMonthlySlots ?? computeMonthlySlots,
		getRevenueStats: overrides?.getRevenueStats ?? getRevenueStats,
		getBookingStats: overrides?.getBookingStats ?? getBookingStats,
		getPendingBookingStats: overrides?.getPendingBookingStats ?? getPendingBookingStats,
		getActiveClientsStats: overrides?.getActiveClientsStats ?? getActiveClientsStats,
		resolveBookingBillingDefaults: overrides?.resolveBookingBillingDefaults ?? resolveBookingBillingDefaults,
		orchestrateBookingCreation: overrides?.orchestrateBookingCreation ?? orchestrateBookingCreation,
		cancelBookingAction: overrides?.cancelBookingAction ?? cancelBookingAction,
		rescheduleBookingAction: overrides?.rescheduleBookingAction ?? rescheduleBookingAction,
		confirmBookingAction: overrides?.confirmBookingAction ?? confirmBookingAction,
		markBookingPaidAction: overrides?.markBookingPaidAction ?? markBookingPaidAction,
		markBookingUnpaidAction: overrides?.markBookingUnpaidAction ?? markBookingUnpaidAction,
		refundBookingAction: overrides?.refundBookingAction ?? refundBookingAction,
		archiveBookingAction: overrides?.archiveBookingAction ?? archiveBookingAction,
		unarchiveBookingAction: overrides?.unarchiveBookingAction ?? unarchiveBookingAction,
		batchCancelBookingsAction: overrides?.batchCancelBookingsAction ?? batchCancelBookingsAction,
		batchMarkBookingsPaidAction: overrides?.batchMarkBookingsPaidAction ?? batchMarkBookingsPaidAction,
		batchMarkBookingsUnpaidAction: overrides?.batchMarkBookingsUnpaidAction ?? batchMarkBookingsUnpaidAction,
		recordAuditLog: overrides?.recordAuditLog ?? recordMcpAuditLog
	}

	async function runAudited(
		meta: { toolName: string; dryRun?: boolean; targetIds?: string[] },
		fn: () => Promise<{ payload: unknown; summary: string; targetIds?: string[] }>
	) {
		const startedAt = Date.now()
		try {
			const { payload, summary, targetIds } = await fn()
			await deps.recordAuditLog(
				{
					userId: ctx.userId,
					toolName: meta.toolName,
					clientId: ctx.clientId,
					dryRun: meta.dryRun,
					targetIds: targetIds ?? meta.targetIds ?? [],
					status: 'success',
					summary,
					durationMs: Date.now() - startedAt
				},
				ctx.supabase
			)
			return jsonToolResult(payload, false)
		} catch (error) {
			const isServiceErr = isBookingServiceError(error)
			const errorCode = isServiceErr ? error.code : 'INTERNAL_ERROR'
			const status: 'blocked' | 'error' = errorCode === 'REFUND_REQUIRED' ? 'blocked' : 'error'
			const message = error instanceof Error ? error.message : 'Unexpected error'

			await deps.recordAuditLog(
				{
					userId: ctx.userId,
					toolName: meta.toolName,
					clientId: ctx.clientId,
					dryRun: meta.dryRun,
					targetIds: meta.targetIds ?? [],
					status,
					errorCode,
					summary: message.slice(0, 300),
					durationMs: Date.now() - startedAt
				},
				ctx.supabase
			)

			return jsonToolResult(
				{
					error: true,
					code: errorCode,
					message,
					...(isServiceErr && error.details ? { details: error.details } : {})
				},
				true
			)
		}
	}

	// Typed wrapper avoiding TS heap blowup from MCP SDK's Zod v3/v4 dual-compat generics
	function registerTool<T extends z.ZodRawShape>(
		name: string,
		config: {
			title: string
			description: string
			inputSchema: T
			annotations?: {
				readOnlyHint?: boolean
				destructiveHint?: boolean
				idempotentHint?: boolean
				openWorldHint?: boolean
			}
		},
		handler: (args: z.infer<z.ZodObject<T>>) => Promise<ReturnType<typeof jsonToolResult>>
	) {
		;(server.registerTool as (...params: unknown[]) => unknown)(name, config, handler)
	}

	// =========================================================================
	// READ TOOLS
	// =========================================================================

	registerTool(
		'list_bookings',
		{
			title: 'List Bookings',
			description:
				'Lists bookings for the authenticated practitioner with associated bill status. Supports filtering by date range (ISO 8601), status, client ID, client name search, and archived visibility. When both startDate and endDate are provided, all bookings in that range are returned; otherwise results are paginated via limit/offset and hasMore indicates if additional pages exist.',
			inputSchema: {
				startDate: z.string().optional().describe('Inclusive ISO 8601 start timestamp (e.g. 2026-12-01T00:00:00Z)'),
				endDate: z.string().optional().describe('Inclusive ISO 8601 end timestamp (e.g. 2026-12-31T23:59:59Z)'),
				status: z.enum(['all', 'pending', 'scheduled', 'completed', 'canceled']).optional(),
				clientId: z.string().optional().describe('Filter by a specific client UUID'),
				customerSearch: z.string().optional().describe('Case-insensitive search by client name'),
				includeArchived: z.boolean().optional().default(false),
				onlyArchived: z.boolean().optional().default(false),
				limit: z.number().int().min(1).max(100).optional().default(25),
				offset: z.number().int().min(0).optional().default(0)
			},
			annotations: { readOnlyHint: true, idempotentHint: true }
		},
		async (args) =>
			runAudited({ toolName: 'list_bookings' }, async () => {
				const filters: BookingFilterOptions = {
					startDate: args.startDate,
					endDate: args.endDate,
					statusFilter: args.status,
					clientId: args.clientId,
					customerSearch: args.customerSearch,
					includeArchived: args.includeArchived,
					onlyArchived: args.onlyArchived
				}
				const result = await deps.getBookingsWithBills(
					ctx.userId,
					{ limit: args.limit, offset: args.offset },
					filters,
					ctx.supabase
				)
				const bookings = result.bookings.map(sanitizeBookingRecord)
				return {
					payload: {
						bookings,
						returnedCount: bookings.length,
						hasMore: result.hasMore,
						nextOffset: result.hasMore ? args.offset + bookings.length : null,
						...(result.total !== undefined ? { totalCount: result.total } : {})
					},
					summary: `Listed ${bookings.length} bookings (hasMore=${result.hasMore})`
				}
			})
	)

	registerTool(
		'get_booking',
		{
			title: 'Get Booking Details',
			description: 'Retrieves full details for a single booking by ID, including its bills and client summary.',
			inputSchema: {
				bookingId: z.string().min(1).describe('Booking UUID')
			},
			annotations: { readOnlyHint: true, idempotentHint: true }
		},
		async ({ bookingId }) =>
			runAudited({ toolName: 'get_booking', targetIds: [bookingId] }, async () => {
				const booking = await deps.getBookingById(bookingId, ctx.supabase)
				if (!booking || booking.user_id !== ctx.userId) {
					throw new BookingServiceError('NOT_FOUND', 'Booking not found')
				}
				const bills = await deps.getBillsForBooking(bookingId, ctx.supabase)
				return {
					payload: {
						booking: sanitizeBookingRecord(booking),
						bills: bills.map((b) => ({
							id: b.id,
							amount: Number(b.amount ?? 0),
							currency: b.currency ?? 'EUR',
							status: b.status,
							billing_type: b.billing_type ?? null,
							paid_at: b.paid_at ?? null,
							sent_at: b.sent_at ?? null,
							refunded_at: b.refunded_at ?? null,
							invoice_id: b.invoice_id ?? null
						}))
					},
					summary: `Fetched booking ${bookingId}`
				}
			})
	)

	registerTool(
		'list_unpaid_bookings',
		{
			title: 'List Unpaid Bookings',
			description:
				'Lists non-canceled bookings whose bill is unpaid (pending, scheduled, sent, or disputed). Ideal for answering "who hasn\'t paid this month?".',
			inputSchema: {
				startDate: z.string().optional().describe('Optional ISO 8601 start date filter on booking start_time'),
				endDate: z.string().optional().describe('Optional ISO 8601 end date filter on booking start_time'),
				clientId: z.string().optional().describe('Optional client UUID filter')
			},
			annotations: { readOnlyHint: true, idempotentHint: true }
		},
		async ({ startDate, endDate, clientId }) =>
			runAudited({ toolName: 'list_unpaid_bookings' }, async () => {
				const bills = await deps.getBillsWithBookings(ctx.userId, undefined, ctx.supabase)
				const unpaidStatuses = new Set(['pending', 'scheduled', 'sent', 'disputed'])

				const items = bills
					.filter((b: any) => {
						if (!unpaidStatuses.has(b.status)) return false
						const bk = Array.isArray(b.booking) ? b.booking[0] : b.booking
						if (!bk || bk.status === 'canceled') return false
						if (clientId && b.client_id !== clientId) return false
						if (startDate && bk.start_time < startDate) return false
						if (endDate && bk.start_time > endDate) return false
						return true
					})
					.map((b: any) => {
						const bk = Array.isArray(b.booking) ? b.booking[0] : b.booking
						return {
							booking_id: b.booking_id,
							bill_id: b.id,
							bill_status: b.status,
							amount: Number(b.amount ?? 0),
							currency: b.currency ?? 'EUR',
							booking_start_time: bk?.start_time ?? null,
							booking_status: bk?.status ?? null,
							client: bk?.client
								? {
										id: bk.client.id,
										name: bk.client.name,
										email: bk.client.email
									}
								: {
										id: b.client_id,
										name: b.client_name ?? null,
										email: b.client_email ?? null
									}
						}
					})

				const totalUnpaidAmount = Math.round(items.reduce((sum, i) => sum + i.amount, 0) * 100) / 100
				return {
					payload: {
						count: items.length,
						totalUnpaidAmount,
						currency: items[0]?.currency || 'EUR',
						items
					},
					summary: `Found ${items.length} unpaid bookings totaling ${totalUnpaidAmount} EUR`
				}
			})
	)

	registerTool(
		'list_clients',
		{
			title: 'List Clients',
			description:
				'Lists the practitioner\'s patients/clients. By default omits sensitive PII (DNI/national_id, address, phone, clinical notes) unless includeSensitiveDetails is explicitly true.',
			inputSchema: {
				search: z.string().optional().describe('Case-insensitive substring match against name, last name, or email'),
				includeSensitiveDetails: z
					.boolean()
					.optional()
					.default(false)
					.describe('Only set true if the practitioner explicitly asks for DNI/national_id, phone, or address'),
				limit: z.number().int().min(1).max(200).optional().default(50)
			},
			annotations: { readOnlyHint: true, idempotentHint: true }
		},
		async ({ search, includeSensitiveDetails, limit }) =>
			runAudited({ toolName: 'list_clients' }, async () => {
				const allClients = await deps.getClientsForUser(ctx.userId, ctx.supabase)
				const term = search?.trim().toLowerCase()
				const filtered = term
					? allClients.filter((c: any) => {
							const haystack = `${c.name || ''} ${c.last_name || ''} ${c.email || ''}`.toLowerCase()
							return haystack.includes(term)
						})
					: allClients

				const sliced = filtered.slice(0, limit).map((c) => sanitizeClientRecord(c, includeSensitiveDetails))
				return {
					payload: {
						totalCount: filtered.length,
						clients: sliced
					},
					summary: `Listed ${sliced.length} clients (sensitive=${Boolean(includeSensitiveDetails)})`
				}
			})
	)

	registerTool(
		'get_available_slots',
		{
			title: 'Get Available Calendar Slots',
			description:
				'Computes bookable time slots for a given month (YYYY-MM) combining weekly availability rules, existing Coco bookings, and Google Calendar events.',
			inputSchema: {
				month: z
					.string()
					.regex(/^\d{4}-\d{2}$/, 'Must be YYYY-MM format')
					.describe('Target month in YYYY-MM format (e.g. 2026-12)'),
				date: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}$/)
					.optional()
					.describe('Optional YYYY-MM-DD filter to return slots for a single day only'),
				durationMin: z.number().int().min(15).max(240).optional().describe('Optional slot duration in minutes'),
				timezone: z.string().optional().default('Europe/Madrid')
			},
			annotations: { readOnlyHint: true, idempotentHint: true }
		},
		async ({ month, date, durationMin, timezone }) =>
			runAudited({ toolName: 'get_available_slots' }, async () => {
				let effectiveDuration = durationMin
				if (!effectiveDuration) {
					try {
						const defaults = await deps.getUserDefaultBillingSettings(ctx.userId, ctx.supabase)
						if (defaults?.meeting_duration_min) {
							effectiveDuration = Number(defaults.meeting_duration_min)
						}
					} catch {
						// Fallback to 60 inside computeMonthlySlots
					}
				}

				let result
				try {
					result = await deps.computeMonthlySlots({
						userId: ctx.userId,
						monthIso: `${month}-01T00:00:00Z`,
						tz: timezone,
						durationMin: effectiveDuration,
						supabase: ctx.supabase
					})
				} catch (err) {
					if (err instanceof CalendarDisconnectedError) {
						throw new BookingServiceError(
							'INVALID_STATE',
							'Google Calendar is not connected or its authorization expired. Please reconnect Google Calendar in Coco Settings -> Calendario before checking availability.'
						)
					}
					throw err
				}

				if (date) {
					const daySlots = result.slotsByDay[date] || []
					return {
						payload: {
							date,
							timezone,
							durationMin: effectiveDuration ?? 60,
							slots: daySlots
						},
						summary: `Computed ${daySlots.length} available slots for ${date}`
					}
				}

				return {
					payload: {
						month,
						timezone,
						durationMin: effectiveDuration ?? 60,
						daysWithSlots: result.daysWithSlots,
						slotsByDay: result.slotsByDay
					},
					summary: `Computed available slots for ${month} (${result.daysWithSlots.length} days with slots)`
				}
			})
	)

	registerTool(
		'get_dashboard_stats',
		{
			title: 'Get Dashboard Stats',
			description: 'Returns monthly revenue, confirmed bookings, pending bookings, and active clients statistics.',
			inputSchema: {},
			annotations: { readOnlyHint: true, idempotentHint: true }
		},
		async () =>
			runAudited({ toolName: 'get_dashboard_stats' }, async () => {
				const [revenue, bookings, pendingBookings, activeClients] = await Promise.all([
					deps.getRevenueStats(ctx.userId, ctx.supabase),
					deps.getBookingStats(ctx.userId, ctx.supabase),
					deps.getPendingBookingStats(ctx.userId, ctx.supabase),
					deps.getActiveClientsStats(ctx.userId, ctx.supabase)
				])
				return {
					payload: {
						revenue: {
							...revenue,
							formattedCurrent: formatCurrency(revenue.current, revenue.currency),
							formattedPrevious: formatCurrency(revenue.previous, revenue.currency)
						},
						bookings,
						pendingBookings,
						activeClients
					},
					summary: `Fetched dashboard stats (current revenue: ${revenue.current} ${revenue.currency})`
				}
			})
	)

	// =========================================================================
	// SINGLE-BOOKING WRITE TOOLS
	// =========================================================================

	registerTool(
		'create_booking',
		{
			title: 'Create Booking',
			description:
				'Creates a new appointment for an existing client, automatically resolving pricing, billing timing, duration, and online/in-person defaults from the client and practitioner settings. Creates the bill, Google Calendar event, and payment email according to settings.',
			inputSchema: {
				clientId: z.string().min(1).describe('Client UUID (look up via list_clients first)'),
				startTime: z.string().min(1).describe('ISO 8601 start timestamp (e.g. 2026-12-29T10:00:00+01:00)'),
				endTime: z
					.string()
					.optional()
					.describe('Optional ISO 8601 end timestamp. Defaults to startTime + resolved consultation duration.'),
				notes: z.string().optional(),
				consultationType: z.enum(['first', 'followup']).optional(),
				mode: z.enum(['online', 'in_person']).optional(),
				locationText: z.string().nullable().optional(),
				overrideAmount: z.number().min(0).optional().describe('Override consultation price in EUR'),
				billingType: z.enum(['per_booking', 'monthly']).optional(),
				suppressEmail: z.boolean().optional().describe('Set true to skip sending payment emails'),
				suppressCalendar: z.boolean().optional().describe('Set true to skip creating a Google Calendar event')
			},
			annotations: { readOnlyHint: false, destructiveHint: false }
		},
		async (args) =>
			runAudited({ toolName: 'create_booking', targetIds: [args.clientId] }, async () => {
				const resolved = await deps.resolveBookingBillingDefaults(
					{
						userId: ctx.userId,
						clientId: args.clientId,
						consultationType: args.consultationType,
						overrides: {
							amount: args.overrideAmount,
							billingType: args.billingType,
							suppressEmail: args.suppressEmail,
							mode: args.mode,
							locationText: args.locationText
						}
					},
					ctx.supabase
				)

				const startDate = new Date(args.startTime)
				if (Number.isNaN(startDate.getTime())) {
					throw new Error('Invalid startTime ISO date string')
				}
				const endIso = args.endTime
					? new Date(args.endTime).toISOString()
					: new Date(startDate.getTime() + resolved.durationMin * 60_000).toISOString()

				const result = await deps.orchestrateBookingCreation(
					{
						userId: ctx.userId,
						clientId: args.clientId,
						startTime: startDate.toISOString(),
						endTime: endIso,
						notes: args.notes,
						consultationType: resolved.consultationType,
						mode: resolved.mode,
						locationText: resolved.locationText
					},
					resolved.billing,
					ctx.supabase,
					{
						suppressCalendar: args.suppressCalendar,
						suppressEmail: args.suppressEmail
					}
				)

				return {
					targetIds: [result.booking.id],
					payload: {
						booking: result.booking,
						bill: {
							id: result.bill.id,
							amount: Number(result.bill.amount ?? 0),
							currency: result.bill.currency ?? 'EUR',
							status: result.bill.status
						},
						resolvedDefaults: {
							consultationType: resolved.consultationType,
							priceSource: resolved.priceSource,
							mode: resolved.mode,
							durationMin: resolved.durationMin
						},
						requiresPayment: result.requiresPayment,
						paymentUrl: result.paymentUrl ?? null,
						warning: result.warning ?? null
					},
					summary: `Created booking ${result.booking.id} for client ${args.clientId}`
				}
			})
	)

	registerTool(
		'reschedule_booking',
		{
			title: 'Reschedule Booking',
			description: 'Moves an existing booking (or single recurring occurrence) to a new start/end time and updates Google Calendar.',
			inputSchema: {
				bookingId: z.string().min(1),
				newStartTime: z.string().min(1).describe('New ISO 8601 start timestamp'),
				newEndTime: z.string().min(1).describe('New ISO 8601 end timestamp')
			},
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
		},
		async (args) =>
			runAudited({ toolName: 'reschedule_booking', targetIds: [args.bookingId] }, async () => {
				const result = await deps.rescheduleBookingAction(
					{
						bookingId: args.bookingId,
						userId: ctx.userId,
						newStartTime: args.newStartTime,
						newEndTime: args.newEndTime
					},
					ctx.supabase
				)
				return {
					payload: result,
					summary: `Rescheduled booking ${args.bookingId} to ${args.newStartTime}`
				}
			})
	)

	registerTool(
		'confirm_booking',
		{
			title: 'Confirm Pending Booking',
			description: 'Manually confirms a pending booking and converts its pending Google Calendar hold into a confirmed invite.',
			inputSchema: {
				bookingId: z.string().min(1)
			},
			annotations: { readOnlyHint: false, destructiveHint: false }
		},
		async ({ bookingId }) =>
			runAudited({ toolName: 'confirm_booking', targetIds: [bookingId] }, async () => {
				const result = await deps.confirmBookingAction({ bookingId, userId: ctx.userId }, ctx.supabase)
				return {
					payload: result,
					summary: `Confirmed booking ${bookingId}`
				}
			})
	)

	registerTool(
		'cancel_booking',
		{
			title: 'Cancel Booking',
			description:
				'Cancels a single booking (or recurring occurrence). For safety, allowRefund and sendEmail default to false, and dryRun=true previews refund/email impact without mutating anything. Always run with dryRun=true first or confirm with the practitioner when a booking may be paid.',
			inputSchema: {
				bookingId: z.string().min(1),
				sendEmail: z.boolean().optional().default(false),
				allowRefund: z
					.boolean()
					.optional()
					.default(false)
					.describe('Must be explicitly true to cancel a booking that has a paid bill (triggers refund)'),
				dryRun: z.boolean().optional().default(false).describe('Preview impact without making any changes')
			},
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
		},
		async (args) =>
			runAudited({ toolName: 'cancel_booking', dryRun: args.dryRun, targetIds: [args.bookingId] }, async () => {
				const result = await deps.cancelBookingAction(
					{
						bookingId: args.bookingId,
						userId: ctx.userId,
						sendEmail: args.sendEmail,
						allowRefund: args.allowRefund,
						dryRun: args.dryRun
					},
					ctx.supabase
				)
				return {
					payload: result,
					summary: args.dryRun
						? `Dry-run cancel preview for ${args.bookingId} (willRefund=${result.willRefund})`
						: `Canceled booking ${args.bookingId} (refunded=${result.willRefund})`
				}
			})
	)

	registerTool(
		'mark_booking_paid',
		{
			title: 'Mark Booking Paid',
			description:
				'Marks a booking\'s bill as manually paid and issues its sequential invoice (YYYY-MM-#). Supports dryRun=true to preview.',
			inputSchema: {
				bookingId: z.string().min(1),
				dryRun: z.boolean().optional().default(false)
			},
			annotations: { readOnlyHint: false, destructiveHint: false }
		},
		async ({ bookingId, dryRun }) =>
			runAudited({ toolName: 'mark_booking_paid', dryRun, targetIds: [bookingId] }, async () => {
				const result = await deps.markBookingPaidAction(
					{ bookingId, userId: ctx.userId, dryRun },
					ctx.supabase
				)
				return {
					payload: result,
					summary: dryRun
						? `Dry-run mark-paid preview for ${bookingId}`
						: `Marked booking ${bookingId} paid (invoice=${result.invoiceId ?? 'none'})`
				}
			})
	)

	registerTool(
		'mark_booking_unpaid',
		{
			title: 'Mark Booking Unpaid (with Credit Note)',
			description:
				'Reverts a MANUALLY marked-paid booking back to pending (unpaid). Automatically issues a sequential credit note (factura rectificativa, R-YYYY-MM) and voids the original invoice if one was issued. Stripe-paid bookings are rejected (use refund_booking instead). Supports dryRun=true.',
			inputSchema: {
				bookingId: z.string().min(1),
				reason: z.string().optional().describe('Reason recorded on the credit note (factura rectificativa)'),
				dryRun: z.boolean().optional().default(false).describe('Preview credit note impact without mutating')
			},
			annotations: { readOnlyHint: false, destructiveHint: true }
		},
		async ({ bookingId, reason, dryRun }) =>
			runAudited({ toolName: 'mark_booking_unpaid', dryRun, targetIds: [bookingId] }, async () => {
				const result = await deps.markBookingUnpaidAction(
					{ bookingId, userId: ctx.userId, reason, dryRun },
					ctx.supabase
				)
				return {
					payload: result,
					summary: dryRun
						? `Dry-run mark-unpaid preview for ${bookingId} (willIssueCreditNote=${result.willIssueCreditNote})`
						: `Marked booking ${bookingId} unpaid (creditNote=${result.creditNoteId ?? 'none'})`
				}
			})
	)

	registerTool(
		'refund_booking',
		{
			title: 'Refund Booking Payment',
			description:
				'Processes a full refund (Stripe or manual) for a paid booking, issues a credit note, and notifies the client. Supports dryRun=true to preview refund amount first.',
			inputSchema: {
				bookingId: z.string().min(1),
				reason: z.string().optional(),
				dryRun: z.boolean().optional().default(false)
			},
			annotations: { readOnlyHint: false, destructiveHint: true }
		},
		async ({ bookingId, reason, dryRun }) =>
			runAudited({ toolName: 'refund_booking', dryRun, targetIds: [bookingId] }, async () => {
				const result = await deps.refundBookingAction(
					{ bookingId, userId: ctx.userId, reason, dryRun },
					ctx.supabase
				)
				return {
					payload: result,
					summary: dryRun
						? `Dry-run refund preview for ${bookingId}`
						: `Refunded booking ${bookingId} (refundId=${result.refund.refundId ?? 'n/a'})`
				}
			})
	)

	registerTool(
		'archive_booking',
		{
			title: 'Archive Booking',
			description: 'Soft-archives a booking so it is hidden from default lists (idempotent).',
			inputSchema: { bookingId: z.string().min(1) },
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
		},
		async ({ bookingId }) =>
			runAudited({ toolName: 'archive_booking', targetIds: [bookingId] }, async () => {
				const result = await deps.archiveBookingAction({ bookingId, userId: ctx.userId }, ctx.supabase)
				return { payload: result, summary: `Archived booking ${bookingId}` }
			})
	)

	registerTool(
		'unarchive_booking',
		{
			title: 'Unarchive Booking',
			description: 'Restores an archived booking back into default lists (idempotent).',
			inputSchema: { bookingId: z.string().min(1) },
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
		},
		async ({ bookingId }) =>
			runAudited({ toolName: 'unarchive_booking', targetIds: [bookingId] }, async () => {
				const result = await deps.unarchiveBookingAction({ bookingId, userId: ctx.userId }, ctx.supabase)
				return { payload: result, summary: `Unarchived booking ${bookingId}` }
			})
	)

	// =========================================================================
	// BATCH WRITE TOOLS
	// =========================================================================

	registerTool(
		'batch_cancel_bookings',
		{
			title: 'Batch Cancel Bookings',
			description:
				'Cancels up to 25 bookings in one call with per-item error isolation. Defaults allowRefunds=false and sendEmail=false so paid bookings are never refunded silently. Strongly recommend calling with dryRun=true first to show the practitioner exact refund & email impact before executing.',
			inputSchema: {
				bookingIds: z.array(z.string().min(1)).min(1).max(25),
				sendEmail: z.boolean().optional().default(false),
				allowRefunds: z.boolean().optional().default(false),
				dryRun: z.boolean().optional().default(false)
			},
			annotations: { readOnlyHint: false, destructiveHint: true }
		},
		async (args) =>
			runAudited({ toolName: 'batch_cancel_bookings', dryRun: args.dryRun, targetIds: args.bookingIds }, async () => {
				const result = await deps.batchCancelBookingsAction(
					{
						bookingIds: args.bookingIds,
						userId: ctx.userId,
						sendEmail: args.sendEmail,
						allowRefunds: args.allowRefunds,
						dryRun: args.dryRun
					},
					ctx.supabase
				)
				return {
					payload: result,
					summary: `${args.dryRun ? '[dryRun] ' : ''}Batch cancel: ${result.succeeded} ok, ${result.blocked} blocked, ${result.skipped} skipped, ${result.failed} failed`
				}
			})
	)

	registerTool(
		'batch_mark_bookings_paid',
		{
			title: 'Batch Mark Bookings Paid',
			description:
				'Marks up to 25 bookings as manually paid (issuing invoices) with per-item error isolation and optional dryRun=true preview.',
			inputSchema: {
				bookingIds: z.array(z.string().min(1)).min(1).max(25),
				dryRun: z.boolean().optional().default(false)
			},
			annotations: { readOnlyHint: false, destructiveHint: false }
		},
		async (args) =>
			runAudited(
				{ toolName: 'batch_mark_bookings_paid', dryRun: args.dryRun, targetIds: args.bookingIds },
				async () => {
					const result = await deps.batchMarkBookingsPaidAction(
						{
							bookingIds: args.bookingIds,
							userId: ctx.userId,
							dryRun: args.dryRun
						},
						ctx.supabase
					)
					return {
						payload: result,
						summary: `${args.dryRun ? '[dryRun] ' : ''}Batch mark-paid: ${result.succeeded} ok (${result.totalAmount} ${result.currency}), ${result.skipped} skipped, ${result.failed} failed`
					}
				}
			)
	)

	registerTool(
		'batch_mark_bookings_unpaid',
		{
			title: 'Batch Mark Bookings Unpaid',
			description:
				'Reverts up to 25 manually-paid bookings back to unpaid, issuing a credit note (factura rectificativa) for each issued invoice. Stripe-paid bookings fail safely per-item. Supports dryRun=true preview.',
			inputSchema: {
				bookingIds: z.array(z.string().min(1)).min(1).max(25),
				reason: z.string().optional(),
				dryRun: z.boolean().optional().default(false)
			},
			annotations: { readOnlyHint: false, destructiveHint: true }
		},
		async (args) =>
			runAudited(
				{ toolName: 'batch_mark_bookings_unpaid', dryRun: args.dryRun, targetIds: args.bookingIds },
				async () => {
					const result = await deps.batchMarkBookingsUnpaidAction(
						{
							bookingIds: args.bookingIds,
							userId: ctx.userId,
							reason: args.reason,
							dryRun: args.dryRun
						},
						ctx.supabase
					)
					return {
						payload: result,
						summary: `${args.dryRun ? '[dryRun] ' : ''}Batch mark-unpaid: ${result.succeeded} ok (${result.creditNotesCount} credit notes), ${result.skipped} skipped, ${result.failed} failed`
					}
				}
			)
	)
}
