import type { SupabaseClient } from '@supabase/supabase-js'
import { addMonths, format, parseISO } from 'date-fns'
import {
	createBookingSeries,
	getBookingSeriesById,
	setBookingSeriesStatus,
	setBookingSeriesMasterEventId,
	getAllStandaloneEventIdsForSeries
} from '@/lib/db/booking-series'
import { orchestrateBookingCreation } from '@/lib/bookings/booking-orchestration-service'
import {
	tagBookingWithSeries,
	getExistingSeriesBookings,
	cancelFutureBookingsForSeries,
	deleteEligibleFutureBookingsForSeries
} from '@/lib/db/bookings'
import { cancelBillsForBookings } from '@/lib/db/bills'
import { generateOccurrences } from '@/lib/dates/recurrence'
import { createMasterRecurringEvent, deleteMasterRecurringEvent } from '@/lib/calendar/master-recurring'
import { deleteCalendarEvent } from '@/lib/calendar/calendar'
import { getClientById } from '@/lib/db/clients'
import { getProfileById } from '@/lib/db/profiles'
import { BookingServiceError } from '@/lib/bookings/errors'

export type SeriesBillingPolicy = 'monthly' | 'right_after' | '24h_before'

export interface CreateBookingSeriesActionInput {
	userId: string
	clientId: string
	timezone: string
	dtstartLocal: string // 'YYYY-MM-DDTHH:mm:ss'
	durationMin: number
	rule: {
		intervalWeeks: 1 | 2
		byWeekday: 0 | 1 | 2 | 3 | 4 | 5 | 6
	}
	billingPolicy: SeriesBillingPolicy
	amount: number
	currency?: 'EUR'
	mode?: 'online' | 'in_person'
	locationText?: string | null
	consultationType?: 'first' | 'followup'
	maxOccurrences?: number
	suppressCalendarNotifications?: boolean
}

export interface CreateBookingSeriesActionResult {
	series_id: string
	created_count: number
	booking_ids: string[]
}

export interface CancelBookingSeriesActionInput {
	seriesId: string
	userId: string
	untilLocal?: string | null
	cancelFuture?: boolean
	deleteFuture?: boolean
}

export interface CancelBookingSeriesActionResult {
	series_id: string
	future_deleted: number
	future_cancelled: number
}

function toLocalIsoNoZ(d: Date): string {
	return format(d, "yyyy-MM-dd'T'HH:mm:ss")
}

function mapPolicyToBilling(policy: SeriesBillingPolicy, amount: number, currency: 'EUR') {
	if (policy === 'monthly') {
		return { type: 'monthly', amount, currency } as const
	}
	const lead = policy === 'right_after' ? -1 : 24
	return { type: 'per_booking', amount, currency, paymentEmailLeadHours: lead } as const
}

/**
 * Creates a recurring booking series, materializes the initial occurrences,
 * and creates a single master recurring Google Calendar event.
 */
export async function createBookingSeriesAction(
	input: CreateBookingSeriesActionInput,
	supabase: SupabaseClient
): Promise<CreateBookingSeriesActionResult> {
	if (!input.userId || !input.clientId) {
		throw new BookingServiceError('VALIDATION_ERROR', 'missing user_id/client_id')
	}
	if (!input.timezone || !input.dtstartLocal || !input.durationMin) {
		throw new BookingServiceError('VALIDATION_ERROR', 'missing timezone/dtstart_local/duration_min')
	}
	if (!input.rule || (input.rule.intervalWeeks !== 1 && input.rule.intervalWeeks !== 2)) {
		throw new BookingServiceError('VALIDATION_ERROR', 'invalid rule.interval_weeks')
	}
	if (input.rule.byWeekday < 0 || input.rule.byWeekday > 6) {
		throw new BookingServiceError('VALIDATION_ERROR', 'invalid rule.by_weekday')
	}
	if (typeof input.amount !== 'number' || Number.isNaN(input.amount) || input.amount < 0) {
		throw new BookingServiceError('VALIDATION_ERROR', 'invalid amount')
	}
	const currency: 'EUR' = input.currency ?? 'EUR'
	if (currency !== 'EUR') {
		throw new BookingServiceError('VALIDATION_ERROR', 'unsupported currency')
	}

	// Verify client exists and belongs to the authenticated practitioner
	const clientRow = await getClientById(input.clientId, supabase)
	if (!clientRow) {
		throw new BookingServiceError('NOT_FOUND', 'client_not_found')
	}
	if (clientRow.user_id !== input.userId) {
		throw new BookingServiceError('FORBIDDEN', 'Unauthorized')
	}

	const normalizedAmount = Math.round(input.amount * 100) / 100
	const maxOccurrences = input.maxOccurrences && input.maxOccurrences > 0 ? input.maxOccurrences : 2

	// Create the booking_series master row
	const { id: seriesId } = await createBookingSeries(supabase, {
		user_id: input.userId,
		client_id: input.clientId,
		timezone: input.timezone,
		dtstart_local: input.dtstartLocal,
		duration_min: input.durationMin,
		interval_weeks: input.rule.intervalWeeks,
		by_weekday: input.rule.byWeekday,
		mode: input.mode ?? null,
		location_text: input.locationText ?? null,
		consultation_type: input.consultationType ?? null
	})

	const startLocal = parseISO(input.dtstartLocal)
	const endLocal = addMonths(startLocal, 1)
	const windowStartLocal = toLocalIsoNoZ(startLocal)
	const windowEndLocal = toLocalIsoNoZ(endLocal)

	const occurrences = generateOccurrences(
		{
			userId: input.userId,
			clientId: input.clientId,
			dtstartLocal: input.dtstartLocal,
			timezone: input.timezone,
			durationMin: input.durationMin,
			rule: {
				recurrenceKind: 'WEEKLY',
				intervalWeeks: input.rule.intervalWeeks,
				byWeekday: input.rule.byWeekday
			}
		},
		windowStartLocal,
		windowEndLocal,
		maxOccurrences
	)

	const existing = await getExistingSeriesBookings(seriesId, supabase)
	const existingIdx = new Set(existing.map((b) => b.occurrence_index))

	const bookingIds: string[] = []
	for (const occ of occurrences) {
		if (existingIdx.has(occ.occurrenceIndex)) continue

		const billing = mapPolicyToBilling(input.billingPolicy, normalizedAmount, currency)

		const result = await orchestrateBookingCreation(
			{
				userId: input.userId,
				clientId: input.clientId,
				startTime: occ.startUtc,
				endTime: occ.endUtc,
				consultationType: input.consultationType,
				mode: input.mode,
				locationText: input.locationText ?? null
			},
			billing as any,
			supabase,
			{ suppressCalendar: true, suppressEmail: true }
		)

		bookingIds.push(result.booking.id)
		await tagBookingWithSeries(result.booking.id, seriesId, occ.occurrenceIndex, supabase)
	}

	// Create single master recurring Google event and save id (best-effort)
	try {
		const profile = await getProfileById(input.userId, supabase)
		const master = await createMasterRecurringEvent({
			userId: input.userId,
			clientName: clientRow.name,
			clientEmail: clientRow.email,
			practitionerName: profile?.name || null,
			practitionerEmail: profile?.email || undefined,
			dtstartLocal: input.dtstartLocal,
			timezone: input.timezone,
			durationMin: input.durationMin,
			intervalWeeks: input.rule.intervalWeeks,
			byWeekday: input.rule.byWeekday as any,
			mode: (input.mode as any) || 'online',
			locationText: input.locationText || null,
			supabaseClient: supabase,
			suppressNotifications: input.suppressCalendarNotifications ?? false
		})
		await setBookingSeriesMasterEventId(supabase, seriesId, master.googleEventId)
	} catch (e) {
		console.error('[series master] failed to create master event', e)
	}

	return {
		series_id: seriesId,
		created_count: bookingIds.length,
		booking_ids: bookingIds
	}
}

/**
 * Ends a recurring booking series, removes its Google Calendar events,
 * and optionally deletes/cancels future bookings and their unpaid bills.
 */
export async function cancelBookingSeriesAction(
	input: CancelBookingSeriesActionInput,
	supabase: SupabaseClient
): Promise<CancelBookingSeriesActionResult> {
	if (!input.seriesId) {
		throw new BookingServiceError('VALIDATION_ERROR', 'missing series_id')
	}

	const series = await getBookingSeriesById(supabase, input.seriesId)
	if (!series) {
		throw new BookingServiceError('NOT_FOUND', 'series_not_found')
	}
	if (series.user_id !== input.userId) {
		throw new BookingServiceError('FORBIDDEN', 'Unauthorized')
	}

	// Stage 1: Update series status (and optional until local wall time)
	await setBookingSeriesStatus(supabase, input.seriesId, 'ended', input.untilLocal ?? null)

	// Stage 1B: If master event exists, delete it from Google and clear the id
	if (series.google_master_event_id) {
		try {
			await deleteMasterRecurringEvent(series.user_id, series.google_master_event_id, supabase)
		} catch (e) {
			console.error('[cancel series] failed deleting master event', e)
		}
		try {
			await setBookingSeriesMasterEventId(supabase, input.seriesId, null)
		} catch (e) {
			console.error('[cancel series] failed clearing master event id', e)
		}
	}

	// Stage 1C: Delete all standalone events for rescheduled occurrences
	try {
		const standaloneEventIds = await getAllStandaloneEventIdsForSeries(supabase, input.seriesId)
		for (const eventId of standaloneEventIds) {
			try {
				const result = await deleteCalendarEvent(eventId, series.user_id, supabase)
				if (result.success) {
					console.log(`[cancel series] deleted standalone event ${eventId}`)
				} else {
					console.warn(`[cancel series] failed to delete standalone event ${eventId}: ${result.error}`)
				}
			} catch (e) {
				console.warn(`[cancel series] error deleting standalone event ${eventId}:`, e)
			}
		}
	} catch (e) {
		console.error('[cancel series] failed fetching/deleting standalone events', e)
	}

	// Stage 2: Optionally delete eligible future bookings (no bills/payments)
	let deleted = 0
	const nowIso = new Date().toISOString()
	if (input.deleteFuture) {
		deleted = await deleteEligibleFutureBookingsForSeries(input.seriesId, nowIso, supabase)
	}

	// Stage 3: Optionally cancel remaining future bookings and their unpaid bills
	let cancelled = 0
	if (input.cancelFuture) {
		cancelled = await cancelFutureBookingsForSeries(input.seriesId, nowIso, supabase)

		if (cancelled > 0) {
			try {
				const { data: cancelledBookings } = await supabase
					.from('bookings')
					.select('id')
					.eq('series_id', input.seriesId)
					.eq('status', 'canceled')
					.gte('start_time', nowIso)

				if (cancelledBookings && cancelledBookings.length > 0) {
					const cancelledBookingIds = cancelledBookings.map((b: any) => b.id)
					const billResult = await cancelBillsForBookings(cancelledBookingIds, supabase)
					console.log(
						`[cancel series] Cancelled ${billResult.cancelled} bills for ${cancelledBookingIds.length} bookings (skipped ${billResult.skipped})`
					)
				}
			} catch (billError) {
				console.error('[cancel series] Failed to cancel bills for cancelled bookings:', billError)
			}
		}
	}

	return {
		series_id: input.seriesId,
		future_deleted: deleted,
		future_cancelled: cancelled
	}
}
