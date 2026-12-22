import type { SupabaseClient } from '@supabase/supabase-js'
import {
	getBookingById,
	getBookingByIdAndUser,
	updateBookingStatus,
	rescheduleBooking,
	updateBookingStandaloneEventId,
	archiveBooking,
	unarchiveBooking,
	type Booking,
	type BookingWithClient
} from '@/lib/db/bookings'
import {
	getCalendarEventsForBooking,
	updateCalendarEventStatus,
	updateCalendarEventType
} from '@/lib/db/calendar-events'
import {
	deleteCalendarEvent,
	cancelCalendarEvent,
	rescheduleCalendarEvent,
	updatePendingToConfirmed
} from '@/lib/calendar/calendar'
import { paymentOrchestrationService } from '@/lib/payments/payment-orchestration-service'
import {
	getBillsForBooking,
	cancelBillsForBookings,
	markBillAsPaid,
	type Bill
} from '@/lib/db/bills'
import {
	sendCancellationNotificationEmail,
	sendCancellationRefundNotificationEmail,
	sendRefundNotificationEmail
} from '@/lib/emails/email-service'
import { getProfileById } from '@/lib/db/profiles'
import { getClientById } from '@/lib/db/clients'
import {
	getBookingSeriesById,
	addExcludedDateToSeries,
	getExcludedDatesForSeries,
	getStandaloneEventIdForOccurrence,
	recordStandaloneEventForOccurrence
} from '@/lib/db/booking-series'
import {
	updateMasterRecurringEventWithExdates,
	createStandaloneOccurrenceEvent,
	deleteOccurrenceInstance
} from '@/lib/calendar/master-recurring'
import { toLocalDateString } from '@/lib/dates/recurrence'
import { ensureInvoiceForBillOnPayment } from '@/lib/invoicing/invoice-orchestration'
import { BookingServiceError } from '@/lib/bookings/errors'

export interface CancelBookingInput {
	bookingId: string
	userId: string
	sendEmail?: boolean
	/**
	 * When false, canceling a booking that has a paid bill is rejected with
	 * BookingServiceError('REFUND_REQUIRED') before any side effects run.
	 * Defaults to true to preserve existing REST API behavior.
	 */
	allowRefund?: boolean
	/**
	 * When true, validates ownership and computes cancellation impact without
	 * mutating DB, Google Calendar, Stripe, or sending emails.
	 */
	dryRun?: boolean
}

export interface CancelBookingResult {
	success: true
	dryRun: boolean
	alreadyCanceled: boolean
	message: string
	booking: {
		id: string
		status: string
		wasReservation?: boolean
		startTime?: string
	}
	isSeriesBooking: boolean
	willRefund: boolean
	refundAmount: number
	currency: string
	refundId?: string
	emailSent: boolean
	willSendEmail: boolean
	willSendCalendarNotification: boolean
	clientEmail: string | null
	clientName: string | null
}

/**
 * Cancels a single booking (or a single occurrence of a recurring series).
 * Handles Google Calendar updates/EXDATEs, unpaid bill/payment cancellation,
 * Stripe refunds when paid, booking status update, and best-effort emails.
 */
export async function cancelBookingAction(
	input: CancelBookingInput,
	supabase: SupabaseClient
): Promise<CancelBookingResult> {
	const {
		bookingId,
		userId,
		sendEmail: sendEmailPreference = false,
		allowRefund = true,
		dryRun = false
	} = input

	if (!bookingId) {
		throw new BookingServiceError('VALIDATION_ERROR', 'Booking ID is required')
	}

	// 1. Get the booking to verify ownership and current status
	const booking = await getBookingById(bookingId, supabase)
	if (!booking) {
		throw new BookingServiceError('NOT_FOUND', 'Booking not found')
	}
	if (booking.user_id !== userId) {
		throw new BookingServiceError('FORBIDDEN', 'Unauthorized')
	}

	// Determine whether a refund would be required for this cancellation (paid bill exists)
	const bills = await getBillsForBooking(bookingId, supabase)
	const paidBill = bills.find((b) => b.status === 'paid') || null
	const willRefund = paidBill !== null
	const refundAmount = paidBill ? Number(paidBill.amount || 0) : 0
	const currency = paidBill?.currency || bills[0]?.currency || 'EUR'
	const isSeriesBooking = booking.series_id != null

	const clientEmail = booking.client?.email || paidBill?.client_email || null
	const clientName = booking.client?.name || paidBill?.client_name || null

	// Send notifications if: booking is paid (willRefund) OR user explicitly chose to send email
	const shouldSendCalendarNotification = willRefund || sendEmailPreference
	const willSendEmail = Boolean(clientEmail) && (willRefund || sendEmailPreference)

	// Idempotency: if booking is already canceled, return success and do nothing
	if (booking.status === 'canceled') {
		return {
			success: true,
			dryRun,
			alreadyCanceled: true,
			message: 'Booking already canceled',
			booking: {
				id: bookingId,
				status: 'canceled',
				startTime: booking.start_time
			},
			isSeriesBooking,
			willRefund,
			refundAmount,
			currency,
			emailSent: false,
			willSendEmail: false,
			willSendCalendarNotification: false,
			clientEmail,
			clientName
		}
	}

	// Dry-run preview: return exact side-effect plan without executing any mutations
	if (dryRun) {
		return {
			success: true,
			dryRun: true,
			alreadyCanceled: false,
			message: willRefund
				? allowRefund
					? 'Preview: booking will be canceled and paid bill will be refunded'
					: 'Preview: booking has a paid bill and would be blocked unless allowRefund is true'
				: 'Preview: booking will be canceled',
			booking: {
				id: bookingId,
				status: booking.status ?? 'unknown',
				wasReservation: booking.status === 'pending',
				startTime: booking.start_time
			},
			isSeriesBooking,
			willRefund,
			refundAmount,
			currency,
			emailSent: false,
			willSendEmail,
			willSendCalendarNotification: shouldSendCalendarNotification,
			clientEmail,
			clientName
		}
	}

	// Guardrail: block refund-triggering cancellation when caller explicitly disallowed refunds
	if (willRefund && !allowRefund) {
		throw new BookingServiceError(
			'REFUND_REQUIRED',
			`Booking ${bookingId} has a paid bill (${refundAmount} ${currency}) and requires allowRefund=true to cancel`
		)
	}

	// 2. Handle calendar event cancellation based on booking status
	try {
		if (isSeriesBooking) {
			// V2: SERIES BOOKING - Handle via EXDATE
			const series = await getBookingSeriesById(supabase, booking.series_id!)
			if (!series) {
				console.warn(`Series ${booking.series_id} not found for booking ${bookingId}`)
			} else {
				const localDate = toLocalDateString(booking.start_time, series.timezone)
				await addExcludedDateToSeries(supabase, booking.series_id!, localDate)

				const allExcluded = await getExcludedDatesForSeries(supabase, booking.series_id!)
				if (series.google_master_event_id) {
					const updateResult = await updateMasterRecurringEventWithExdates({
						userId,
						googleEventId: series.google_master_event_id,
						excludedDates: allExcluded,
						timezone: series.timezone,
						supabaseClient: supabase
					})

					if (updateResult.success) {
						console.log(
							`Master recurring event updated with EXDATE for booking ${bookingId} (date: ${localDate})`
						)
					} else {
						console.error(
							`Failed to update master event with EXDATE for booking ${bookingId}:`,
							updateResult.error
						)
					}
				}

				if (booking.google_standalone_event_id) {
					try {
						const standaloneResult = await cancelCalendarEvent(
							booking.google_standalone_event_id,
							userId,
							supabase,
							!shouldSendCalendarNotification
						)
						if (standaloneResult.success) {
							console.log(`Standalone event cancelled for rescheduled occurrence ${bookingId}`)
						}
					} catch (standaloneError) {
						console.warn(
							`Failed to cancel standalone event for booking ${bookingId}:`,
							standaloneError
						)
					}
				}
			}
		} else {
			// SINGLE BOOKING
			const calendarEvents = await getCalendarEventsForBooking(bookingId, supabase)
			const activeEvent = calendarEvents.find((event) => event.event_status !== 'cancelled')

			if (activeEvent) {
				let calendarResult

				if (booking.status === 'pending') {
					calendarResult = await deleteCalendarEvent(activeEvent.google_event_id, userId, supabase)
				} else {
					calendarResult = await cancelCalendarEvent(
						activeEvent.google_event_id,
						userId,
						supabase,
						!shouldSendCalendarNotification
					)
				}

				if (calendarResult.success) {
					await updateCalendarEventStatus(activeEvent.id, 'cancelled', supabase)
					console.log(
						`Calendar event ${booking.status === 'pending' ? 'deleted' : 'cancelled'} for booking ${bookingId}: ${activeEvent.google_event_id}`
					)
				} else {
					console.error(
						`Failed to ${booking.status === 'pending' ? 'delete' : 'cancel'} calendar event for booking ${bookingId}:`,
						calendarResult.error
					)
				}
			} else {
				console.warn(`No active calendar event found for booking ${bookingId}`)
			}
		}
	} catch (calendarError) {
		console.error(`Calendar cancellation error for booking ${bookingId}:`, calendarError)
		// Don't fail the booking cancellation if calendar update fails
	}

	// 3. Cancel payments and bills for non-recurring bookings
	if (!isSeriesBooking) {
		const bookingBills = await getBillsForBooking(bookingId, supabase)
		const cancellableStatuses = new Set(['pending', 'scheduled', 'sent', 'disputed'])
		const hasUnpaidBills = bookingBills.some((b) => cancellableStatuses.has(b.status))

		if (hasUnpaidBills) {
			try {
				if (booking.status === 'pending') {
					const paymentResult = await paymentOrchestrationService.cancelPaymentForBooking(
						bookingId,
						supabase
					)

					if (paymentResult.success) {
						console.log(`Payment cancelled for booking ${bookingId}`)
					} else {
						console.error(
							`Failed to cancel payment for booking ${bookingId}:`,
							paymentResult.error
						)
					}
				} else {
					const result = await cancelBillsForBookings(bookingId, supabase)
					console.log(
						`Cancelled ${result.cancelled} bills for scheduled booking ${bookingId} (skipped ${result.skipped})`
					)
				}
			} catch (paymentError) {
				console.error(`Payment cancellation error for booking ${bookingId}:`, paymentError)
			}
		}
	}

	// 3B. Cancel bills for recurring bookings (regardless of booking status)
	if (isSeriesBooking) {
		try {
			const result = await cancelBillsForBookings(bookingId, supabase)
			console.log(
				`Cancelled ${result.cancelled} bills for recurring booking ${bookingId} (skipped ${result.skipped})`
			)
		} catch (billError) {
			console.error(`Failed to cancel bills for recurring booking ${bookingId}:`, billError)
		}
	}

	// 3.5. Refund payment if the booking has a paid bill (confirmed, paid)
	let refundId: string | undefined
	if (willRefund) {
		let refundResult
		try {
			refundResult = await paymentOrchestrationService.refundBookingPayment(
				bookingId,
				'cancellation',
				supabase
			)
		} catch (refundError) {
			throw new BookingServiceError('PAYMENT_ERROR', 'Failed to refund payment', {
				details: refundError instanceof Error ? refundError.message : 'Unknown error',
				cause: refundError
			})
		}

		if (!refundResult.success) {
			throw new BookingServiceError(
				'PAYMENT_ERROR',
				`Refund failed: ${refundResult.error || 'Unknown error'}`
			)
		}

		refundId = refundResult.refundId
	}

	// 4. Update booking status to canceled
	await updateBookingStatus(bookingId, 'canceled', supabase)

	// 4.5 Send emails (best-effort)
	try {
		const profile = await getProfileById(userId, supabase)
		const practitionerName = profile?.name || undefined
		const resolvedEmail = clientEmail || ''
		const resolvedName = clientName || 'Paciente'
		if (resolvedEmail) {
			if (willRefund && refundId) {
				await sendCancellationRefundNotificationEmail({
					to: resolvedEmail,
					clientName: resolvedName,
					amount: paidBill?.amount || 0,
					currency: paidBill?.currency || 'EUR',
					practitionerName,
					refundId,
					consultationDate: booking.start_time
				})
			} else if (sendEmailPreference) {
				await sendCancellationNotificationEmail({
					to: resolvedEmail,
					clientName: resolvedName,
					consultationDate: booking.start_time,
					practitionerName
				})
			}
		}
	} catch (emailError) {
		console.warn('Cancel email send failed:', emailError)
	}

	const isPending = booking.status === 'pending'
	return {
		success: true,
		dryRun: false,
		alreadyCanceled: false,
		message: isPending
			? 'Booking canceled and payment link invalidated'
			: 'Booking canceled and attendees notified',
		booking: {
			id: bookingId,
			status: 'canceled',
			wasReservation: isPending,
			startTime: booking.start_time
		},
		isSeriesBooking,
		willRefund,
		refundAmount,
		currency,
		refundId,
		emailSent: willRefund ? !!refundId : sendEmailPreference,
		willSendEmail,
		willSendCalendarNotification: shouldSendCalendarNotification,
		clientEmail,
		clientName
	}
}

export interface RescheduleBookingInput {
	bookingId: string
	userId: string
	newStartTime: string
	newEndTime: string
}

export interface RescheduleBookingResult {
	success: true
	message: string
	booking: Booking
	calendarUpdateSuccess: boolean
	warning?: string
	calendarError?: string
}

/**
 * Reschedules a single booking or a single occurrence of a recurring series.
 */
export async function rescheduleBookingAction(
	input: RescheduleBookingInput,
	supabase: SupabaseClient
): Promise<RescheduleBookingResult> {
	const { bookingId, userId, newStartTime, newEndTime } = input

	if (!bookingId) {
		throw new BookingServiceError('VALIDATION_ERROR', 'Booking ID is required')
	}
	if (!newStartTime || !newEndTime) {
		throw new BookingServiceError('VALIDATION_ERROR', 'New start time and end time are required')
	}

	const startDate = new Date(newStartTime)
	const endDate = new Date(newEndTime)

	if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
		throw new BookingServiceError('VALIDATION_ERROR', 'Invalid date format')
	}

	if (startDate >= endDate) {
		throw new BookingServiceError('VALIDATION_ERROR', 'Start time must be before end time')
	}

	const booking = await getBookingByIdAndUser(bookingId, userId, supabase)
	if (!booking) {
		throw new BookingServiceError('NOT_FOUND', 'Booking not found')
	}

	if (booking.status === 'canceled' || booking.status === 'completed') {
		throw new BookingServiceError('INVALID_STATE', 'Cannot reschedule canceled or completed bookings')
	}

	const isSeriesBooking = booking.series_id != null && booking.occurrence_index != null
	let calendarUpdateSuccess = true
	let calendarError: string | undefined

	if (isSeriesBooking) {
		const series = await getBookingSeriesById(supabase, booking.series_id!)
		if (!series) {
			console.warn(`Series ${booking.series_id} not found for booking ${bookingId}`)
			calendarUpdateSuccess = false
			calendarError = 'Series not found'
		} else {
			const existingStandaloneId = await getStandaloneEventIdForOccurrence(
				supabase,
				booking.series_id!,
				booking.occurrence_index!
			)

			if (existingStandaloneId) {
				const calendarResult = await rescheduleCalendarEvent(
					{
						googleEventId: existingStandaloneId,
						userId,
						newStartTime: startDate.toISOString(),
						newEndTime: endDate.toISOString()
					},
					supabase
				)

				if (!calendarResult.success) {
					calendarUpdateSuccess = false
					calendarError = calendarResult.error
					console.error('Failed to reschedule standalone event:', calendarResult.error)
				}
			} else {
				if (series.google_master_event_id) {
					const deleteResult = await deleteOccurrenceInstance({
						userId,
						masterEventId: series.google_master_event_id,
						occurrenceStartTimeUtc: booking.start_time,
						timezone: series.timezone,
						supabaseClient: supabase
					})

					if (!deleteResult.success) {
						console.warn(`Failed to delete occurrence instance: ${deleteResult.error}`)
					}
				}

				const originalLocalDate = toLocalDateString(booking.start_time, series.timezone)
				await addExcludedDateToSeries(supabase, booking.series_id!, originalLocalDate)

				const allExcluded = await getExcludedDatesForSeries(supabase, booking.series_id!)
				if (series.google_master_event_id) {
					const updateResult = await updateMasterRecurringEventWithExdates({
						userId,
						googleEventId: series.google_master_event_id,
						excludedDates: allExcluded,
						timezone: series.timezone,
						supabaseClient: supabase
					})

					if (!updateResult.success) {
						console.warn(`Failed to update master event with EXDATE: ${updateResult.error}`)
					}
				}

				try {
					const client = await getClientById(booking.client_id, supabase)
					const profile = await getProfileById(userId, supabase)

					if (!client) {
						throw new Error('Client not found')
					}

					const standalone = await createStandaloneOccurrenceEvent({
						userId,
						seriesId: booking.series_id!,
						occurrenceIndex: booking.occurrence_index!,
						clientName: client.name,
						clientEmail: client.email,
						practitionerName: profile?.name || null,
						newStartTime: startDate.toISOString(),
						newEndTime: endDate.toISOString(),
						timezone: series.timezone,
						mode: series.mode as 'online' | 'in_person' | undefined,
						locationText: series.location_text || null,
						supabaseClient: supabase
					})

					await recordStandaloneEventForOccurrence(
						supabase,
						booking.series_id!,
						booking.occurrence_index!,
						standalone.googleEventId
					)

					await updateBookingStandaloneEventId(bookingId, standalone.googleEventId, supabase)

					console.log(
						`Created standalone event ${standalone.googleEventId} for rescheduled occurrence ${bookingId}`
					)
				} catch (standaloneError) {
					console.error(`Failed to create standalone event for booking ${bookingId}:`, standaloneError)
					calendarUpdateSuccess = false
					calendarError = standaloneError instanceof Error ? standaloneError.message : 'Unknown error'
				}
			}
		}
	} else {
		const calendarEvents = await getCalendarEventsForBooking(bookingId, supabase)

		if (calendarEvents.length > 0) {
			const calendarEvent = calendarEvents[0]

			if (calendarEvent.google_event_id) {
				const calendarResult = await rescheduleCalendarEvent(
					{
						googleEventId: calendarEvent.google_event_id,
						userId,
						newStartTime: startDate.toISOString(),
						newEndTime: endDate.toISOString()
					},
					supabase
				)

				if (!calendarResult.success) {
					calendarUpdateSuccess = false
					calendarError = calendarResult.error
					console.error('Failed to reschedule Google Calendar event:', calendarResult.error)
				}
			}
		}
	}

	const updatedBooking = await rescheduleBooking(
		bookingId,
		userId,
		startDate.toISOString(),
		endDate.toISOString(),
		supabase
	)

	return {
		success: true,
		message: 'Booking rescheduled successfully',
		booking: updatedBooking,
		calendarUpdateSuccess,
		...(calendarUpdateSuccess
			? {}
			: {
					warning:
						'Calendar event could not be updated. Please check your Google Calendar manually.',
					calendarError
				})
	}
}

export interface ConfirmBookingInput {
	bookingId: string
	userId: string
}

export interface ConfirmBookingResult {
	success: true
	message: string
	booking: {
		id: string
		status: 'scheduled'
	}
	calendarUpdated: boolean
	calendarWarning?: string
}

/**
 * Manually confirms a pending booking and converts its pending calendar event to confirmed.
 */
export async function confirmBookingAction(
	input: ConfirmBookingInput,
	supabase: SupabaseClient
): Promise<ConfirmBookingResult> {
	const { bookingId, userId } = input
	if (!bookingId) {
		throw new BookingServiceError('VALIDATION_ERROR', 'Booking ID is required')
	}

	const booking = await getBookingById(bookingId, supabase)
	if (!booking) {
		throw new BookingServiceError('NOT_FOUND', 'Booking not found')
	}
	if (booking.user_id !== userId) {
		throw new BookingServiceError('FORBIDDEN', 'Unauthorized')
	}
	if (booking.status === 'scheduled') {
		throw new BookingServiceError('INVALID_STATE', 'Booking is already confirmed')
	}
	if (booking.status !== 'pending') {
		throw new BookingServiceError('INVALID_STATE', 'Only pending bookings can be confirmed')
	}

	await updateBookingStatus(bookingId, 'scheduled', supabase)

	let calendarUpdated = false
	let calendarWarning: string | undefined

	try {
		const [practitioner, client] = await Promise.all([
			getProfileById(userId, supabase),
			getClientById(booking.client_id, supabase)
		])

		if (!practitioner) {
			throw new Error(`Practitioner profile not found: ${userId}`)
		}
		if (!client) {
			throw new Error(`Client not found: ${booking.client_id}`)
		}

		const existingEvents = await getCalendarEventsForBooking(bookingId, supabase)
		const pendingEvent = existingEvents.find((event) => event.event_type === 'pending')

		if (pendingEvent) {
			const calendarResult = await updatePendingToConfirmed(
				{
					googleEventId: pendingEvent.google_event_id,
					userId,
					clientName: client.name,
					clientEmail: client.email,
					practitionerName: practitioner.name || 'Practitioner',
					practitionerEmail: practitioner.email,
					bookingId
				},
				supabase
			)

			if (calendarResult.success && calendarResult.googleEventId) {
				await updateCalendarEventType(pendingEvent.id, 'confirmed', supabase)
				calendarUpdated = true

				if (calendarResult.googleMeetLink) {
					const { error: updateError } = await supabase
						.from('calendar_events')
						.update({
							google_meet_link: calendarResult.googleMeetLink,
							event_status: 'updated'
						})
						.eq('id', pendingEvent.id)

					if (updateError) {
						console.error(`Failed to update Meet link for event ${pendingEvent.id}:`, updateError)
					}
				}
			} else {
				calendarWarning = calendarResult.error || 'calendar_update_failed'
				console.error(`Failed to update calendar event for booking ${bookingId}:`, calendarResult.error)
			}
		} else {
			calendarWarning = 'no_pending_event'
			console.warn(`No pending calendar event found for booking ${bookingId}`)
		}
	} catch (calendarError) {
		calendarWarning = calendarError instanceof Error ? calendarError.message : 'calendar_error'
		console.error(`Calendar update error for booking ${bookingId}:`, calendarError)
	}

	return {
		success: true,
		message: 'Booking confirmed successfully',
		booking: {
			id: bookingId,
			status: 'scheduled'
		},
		calendarUpdated,
		calendarWarning
	}
}

export interface MarkBookingPaidInput {
	bookingId: string
	userId: string
	/**
	 * When true, validates ownership and bill state without mutating DB or issuing an invoice.
	 */
	dryRun?: boolean
}

export interface MarkBookingPaidResult {
	success: true
	dryRun: boolean
	alreadyPaid: boolean
	message: string
	booking: {
		id: string
	}
	bill: Bill
	invoiceId?: string
	invoiceError?: unknown
}

/**
 * Manually marks a booking's associated bill as paid and ensures an invoice is issued.
 */
export async function markBookingPaidAction(
	input: MarkBookingPaidInput,
	supabase: SupabaseClient
): Promise<MarkBookingPaidResult> {
	const { bookingId, userId, dryRun = false } = input
	if (!bookingId) {
		throw new BookingServiceError('VALIDATION_ERROR', 'Booking ID is required')
	}

	const booking = await getBookingById(bookingId, supabase)
	if (!booking) {
		throw new BookingServiceError('NOT_FOUND', 'Booking not found')
	}
	if (booking.user_id !== userId) {
		throw new BookingServiceError('FORBIDDEN', 'Unauthorized')
	}

	const bills = await getBillsForBooking(bookingId, supabase)
	if (!bills || bills.length === 0) {
		throw new BookingServiceError('NOT_FOUND', 'No bill found for this booking')
	}

	const targetBill = bills[0]
	if (targetBill.status === 'paid') {
		if (dryRun) {
			return {
				success: true,
				dryRun: true,
				alreadyPaid: true,
				message: 'Preview: bill is already marked as paid',
				booking: { id: bookingId },
				bill: targetBill
			}
		}
		throw new BookingServiceError('INVALID_STATE', 'Bill is already marked as paid')
	}

	if (dryRun) {
		return {
			success: true,
			dryRun: true,
			alreadyPaid: false,
			message: 'Preview: bill will be marked as paid and invoice will be issued',
			booking: { id: bookingId },
			bill: targetBill
		}
	}

	const paidBill = await markBillAsPaid(targetBill.id, supabase)

	let invoiceId: string | undefined
	let invoiceError: unknown
	try {
		if (paidBill && paidBill.id) {
			invoiceId = await ensureInvoiceForBillOnPayment(
				{
					billId: paidBill.id,
					userId: booking.user_id,
					snapshot: {
						clientId: paidBill.client_id ?? null,
						clientName: paidBill.client_name || 'Paciente',
						clientEmail: paidBill.client_email || '',
						amount: Number(paidBill.amount || 0),
						currency: paidBill.currency || 'EUR'
					},
					receiptUrl: null,
					stripeSessionId: null
				},
				supabase
			)
		}
	} catch (invErr) {
		invoiceError = invErr
		console.error(`Failed to ensure invoice for paid bill ${paidBill?.id}:`, invErr)
	}

	return {
		success: true,
		dryRun: false,
		alreadyPaid: false,
		message: 'Payment marked as received successfully',
		booking: { id: bookingId },
		bill: paidBill,
		invoiceId,
		invoiceError
	}
}

export interface RefundBookingInput {
	bookingId: string
	userId: string
	reason?: string
}

export interface RefundBookingResult {
	success: true
	message: string
	refund: {
		bookingId: string
		refundId?: string
		status: 'refunded'
		reason: string
	}
}

/**
 * Processes a full Stripe refund for a paid booking and sends a best-effort email notification.
 */
export async function refundBookingAction(
	input: RefundBookingInput,
	supabase: SupabaseClient
): Promise<RefundBookingResult> {
	const { bookingId, userId, reason } = input
	if (!bookingId) {
		throw new BookingServiceError('VALIDATION_ERROR', 'Booking ID is required')
	}

	const booking = await getBookingById(bookingId, supabase)
	if (!booking) {
		throw new BookingServiceError('NOT_FOUND', 'Booking not found')
	}
	if (booking.user_id !== userId) {
		throw new BookingServiceError('FORBIDDEN', 'Unauthorized')
	}

	const refundResult = await paymentOrchestrationService.refundBookingPayment(bookingId, reason, supabase)

	if (!refundResult.success) {
		const isNoPaidBill = refundResult.error?.includes('No paid bill')
		throw new BookingServiceError(
			isNoPaidBill ? 'INVALID_STATE' : 'PAYMENT_ERROR',
			'Refund failed',
			{
				statusCode: isNoPaidBill ? 400 : 500,
				details: refundResult.error
			}
		)
	}

	// Best-effort email notification
	try {
		const paidBill = (await getBillsForBooking(bookingId, supabase)).find(
			(b) => b.status === 'paid' || b.status === 'refunded'
		)
		const clientEmail = booking.client?.email || paidBill?.client_email || ''
		const clientName = booking.client?.name || paidBill?.client_name || 'Paciente'
		const profile = await getProfileById(userId, supabase)
		const practitionerName = profile?.name || undefined
		if (clientEmail && paidBill) {
			await sendRefundNotificationEmail({
				to: clientEmail,
				clientName,
				amount: paidBill.amount,
				currency: paidBill.currency,
				practitionerName,
				refundId: refundResult.refundId,
				consultationDate: booking.start_time
			})
		}
	} catch (emailError) {
		console.warn('Refund email send failed:', emailError)
	}

	return {
		success: true,
		message: 'Refund processed successfully',
		refund: {
			bookingId,
			refundId: refundResult.refundId,
			status: 'refunded',
			reason: reason || 'Full refund requested'
		}
	}
}

export interface ArchiveBookingResult {
	success: true
	booking: Booking | BookingWithClient
}

/**
 * Soft-archives a booking (idempotent).
 */
export async function archiveBookingAction(
	input: { bookingId: string; userId: string },
	supabase: SupabaseClient
): Promise<ArchiveBookingResult> {
	const { bookingId, userId } = input
	if (!bookingId) {
		throw new BookingServiceError('VALIDATION_ERROR', 'Booking ID is required')
	}

	const booking = await getBookingById(bookingId, supabase)
	if (!booking) {
		throw new BookingServiceError('NOT_FOUND', 'Booking not found')
	}
	if (booking.user_id !== userId) {
		throw new BookingServiceError('FORBIDDEN', 'Unauthorized')
	}
	if (booking.archived_at) {
		return { success: true, booking }
	}

	const updated = await archiveBooking(bookingId, userId, supabase)
	return { success: true, booking: updated }
}

/**
 * Restores an archived booking (idempotent).
 */
export async function unarchiveBookingAction(
	input: { bookingId: string; userId: string },
	supabase: SupabaseClient
): Promise<ArchiveBookingResult> {
	const { bookingId, userId } = input
	if (!bookingId) {
		throw new BookingServiceError('VALIDATION_ERROR', 'Booking ID is required')
	}

	const booking = await getBookingById(bookingId, supabase)
	if (!booking) {
		throw new BookingServiceError('NOT_FOUND', 'Booking not found')
	}
	if (booking.user_id !== userId) {
		throw new BookingServiceError('FORBIDDEN', 'Unauthorized')
	}
	if (!booking.archived_at) {
		return { success: true, booking }
	}

	const updated = await unarchiveBooking(bookingId, userId, supabase)
	return { success: true, booking: updated }
}
