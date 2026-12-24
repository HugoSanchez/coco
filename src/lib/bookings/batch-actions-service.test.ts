import test from 'node:test'
import assert from 'node:assert/strict'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
	batchCancelBookingsAction,
	batchMarkBookingsPaidAction,
	batchMarkBookingsUnpaidAction
} from '@/lib/bookings/batch-actions-service'
import { BookingServiceError } from '@/lib/bookings/errors'
import type {
	CancelBookingResult,
	MarkBookingPaidResult,
	MarkBookingUnpaidResult
} from '@/lib/bookings/booking-actions-service'

const dummySupabase = {} as SupabaseClient

function makeCancelResult(overrides: Partial<CancelBookingResult> = {}): CancelBookingResult {
	return {
		success: true,
		dryRun: false,
		alreadyCanceled: false,
		message: 'Booking canceled',
		booking: { id: 'b-1', status: 'canceled' },
		isSeriesBooking: false,
		willRefund: false,
		refundAmount: 0,
		currency: 'EUR',
		emailSent: false,
		willSendEmail: false,
		willSendCalendarNotification: false,
		clientEmail: 'client@example.com',
		clientName: 'Ana',
		...overrides
	}
}

test('batchCancelBookingsAction dryRun previews refunds and marks paid bookings blocked when allowRefunds is false', async () => {
	const result = await batchCancelBookingsAction(
		{
			bookingIds: ['b-unpaid', 'b-paid', 'b-canceled', 'b-unpaid'], // duplicate intentionally included
			userId: 'user-1',
			dryRun: true
		},
		dummySupabase,
		{
			cancelBooking: async ({ bookingId, allowRefund, dryRun }) => {
				assert.equal(allowRefund, false)
				assert.equal(dryRun, true)
				if (bookingId === 'b-unpaid') {
					return makeCancelResult({ booking: { id: bookingId, status: 'scheduled' }, dryRun: true })
				}
				if (bookingId === 'b-paid') {
					return makeCancelResult({
						booking: { id: bookingId, status: 'scheduled' },
						dryRun: true,
						willRefund: true,
						refundAmount: 65,
						message: 'Preview: blocked'
					})
				}
				return makeCancelResult({
					booking: { id: bookingId, status: 'canceled' },
					dryRun: true,
					alreadyCanceled: true,
					message: 'Booking already canceled'
				})
			}
		}
	)

	assert.equal(result.dryRun, true)
	assert.equal(result.totalRequested, 3)
	assert.equal(result.succeeded, 1)
	assert.equal(result.blocked, 1)
	assert.equal(result.skipped, 1)
	assert.equal(result.failed, 0)
	assert.equal(result.wouldRefundCount, 1)
	assert.equal(result.totalRefundAmount, 65)
	assert.deepEqual(
		result.results.map((r) => [r.bookingId, r.status]),
		[
			['b-unpaid', 'succeeded'],
			['b-paid', 'blocked'],
			['b-canceled', 'skipped']
		]
	)
})

test('batchCancelBookingsAction isolates REFUND_REQUIRED and NOT_FOUND per item without aborting batch', async () => {
	const result = await batchCancelBookingsAction(
		{
			bookingIds: ['b-ok', 'b-paid', 'b-missing'],
			userId: 'user-1',
			allowRefunds: false
		},
		dummySupabase,
		{
			cancelBooking: async ({ bookingId }) => {
				if (bookingId === 'b-paid') {
					throw new BookingServiceError('REFUND_REQUIRED', 'Paid booking requires allowRefund=true')
				}
				if (bookingId === 'b-missing') {
					throw new BookingServiceError('NOT_FOUND', 'Booking not found')
				}
				return makeCancelResult({ booking: { id: bookingId, status: 'canceled' } })
			}
		}
	)

	assert.equal(result.succeeded, 1)
	assert.equal(result.blocked, 1)
	assert.equal(result.failed, 1)
	assert.equal(result.results[1].errorCode, 'REFUND_REQUIRED')
	assert.equal(result.results[2].errorCode, 'NOT_FOUND')
})

test('batchCancelBookingsAction enforces maxBatchSize and rejects empty arrays', async () => {
	await assert.rejects(
		() => batchCancelBookingsAction({ bookingIds: [], userId: 'user-1' }, dummySupabase),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'VALIDATION_ERROR'
	)

	await assert.rejects(
		() =>
			batchCancelBookingsAction(
				{ bookingIds: ['b-1', 'b-2', 'b-3'], userId: 'user-1', maxBatchSize: 2 },
				dummySupabase
			),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'VALIDATION_ERROR'
	)
})

test('batchMarkBookingsPaidAction summarizes totals, skips already-paid, and isolates failures', async () => {
	const result = await batchMarkBookingsPaidAction(
		{
			bookingIds: ['b-1', 'b-2', 'b-3', 'b-4'],
			userId: 'user-1',
			dryRun: false,
			concurrency: 2
		},
		dummySupabase,
		{
			markPaid: async ({ bookingId }): Promise<MarkBookingPaidResult> => {
				if (bookingId === 'b-1') {
					return {
						success: true,
						dryRun: false,
						alreadyPaid: false,
						message: 'Paid',
						booking: { id: bookingId },
						bill: { amount: 50, currency: 'EUR' } as any,
						invoiceId: 'inv-1'
					}
				}
				if (bookingId === 'b-2') {
					return {
						success: true,
						dryRun: false,
						alreadyPaid: false,
						message: 'Paid',
						booking: { id: bookingId },
						bill: { amount: 75.5, currency: 'EUR' } as any,
						invoiceId: 'inv-2'
					}
				}
				if (bookingId === 'b-3') {
					throw new BookingServiceError('INVALID_STATE', 'Bill is already marked as paid')
				}
				throw new BookingServiceError('FORBIDDEN', 'Unauthorized')
			}
		}
	)

	assert.equal(result.succeeded, 2)
	assert.equal(result.skipped, 1)
	assert.equal(result.failed, 1)
	assert.equal(result.totalAmount, 125.5)
	assert.deepEqual(
		result.results.map((r) => [r.bookingId, r.status]),
		[
			['b-1', 'succeeded'],
			['b-2', 'succeeded'],
			['b-3', 'skipped'],
			['b-4', 'failed']
		]
	)
})

test('batchMarkBookingsUnpaidAction counts credit notes, skips already-unpaid, and isolates Stripe errors', async () => {
	const result = await batchMarkBookingsUnpaidAction(
		{
			bookingIds: ['b-manual', 'b-unpaid', 'b-stripe'],
			userId: 'user-1',
			reason: 'Corrección manual'
		},
		dummySupabase,
		{
			markUnpaid: async ({ bookingId }): Promise<MarkBookingUnpaidResult> => {
				if (bookingId === 'b-manual') {
					return {
						success: true,
						dryRun: false,
						alreadyUnpaid: false,
						message: 'Marked unpaid with credit note',
						booking: { id: bookingId },
						bill: { amount: 60, currency: 'EUR' } as any,
						willIssueCreditNote: true,
						creditNoteId: 'cn-1',
						rectifiedInvoiceId: 'inv-1'
					}
				}
				if (bookingId === 'b-unpaid') {
					throw new BookingServiceError('INVALID_STATE', 'Bill is already unpaid')
				}
				throw new BookingServiceError(
					'INVALID_STATE',
					'Stripe-paid bookings cannot be marked unpaid; process a refund instead'
				)
			}
		}
	)

	assert.equal(result.succeeded, 1)
	assert.equal(result.skipped, 1)
	assert.equal(result.failed, 1)
	assert.equal(result.creditNotesCount, 1)
	assert.equal(result.totalAmount, 60)
	assert.deepEqual(
		result.results.map((r) => [r.bookingId, r.status]),
		[
			['b-manual', 'succeeded'],
			['b-unpaid', 'skipped'],
			['b-stripe', 'failed']
		]
	)
})
