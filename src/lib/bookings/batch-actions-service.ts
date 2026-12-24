import type { SupabaseClient } from '@supabase/supabase-js'
import {
	cancelBookingAction,
	markBookingPaidAction,
	markBookingUnpaidAction,
	type CancelBookingInput,
	type CancelBookingResult,
	type MarkBookingPaidInput,
	type MarkBookingPaidResult,
	type MarkBookingUnpaidInput,
	type MarkBookingUnpaidResult
} from '@/lib/bookings/booking-actions-service'
import { BookingServiceError, isBookingServiceError } from '@/lib/bookings/errors'

export const DEFAULT_MAX_BATCH_SIZE = 25
export const DEFAULT_BATCH_CONCURRENCY = 4

export interface BatchCancelBookingsInput {
	bookingIds: string[]
	userId: string
	/** Defaults to false for safety in automated/batch flows */
	sendEmail?: boolean
	/** Defaults to false so paid bookings are never silently refunded in a batch */
	allowRefunds?: boolean
	/** When true, computes the full impact without mutating anything */
	dryRun?: boolean
	maxBatchSize?: number
	concurrency?: number
}

export interface BatchCancelItemResult {
	bookingId: string
	status: 'succeeded' | 'skipped' | 'blocked' | 'failed'
	dryRun: boolean
	message: string
	willRefund?: boolean
	refundAmount?: number
	currency?: string
	refundId?: string
	willSendEmail?: boolean
	emailSent?: boolean
	errorCode?: string
}

export interface BatchCancelBookingsResult {
	dryRun: boolean
	totalRequested: number
	succeeded: number
	skipped: number
	blocked: number
	failed: number
	wouldRefundCount: number
	totalRefundAmount: number
	currency: string
	results: BatchCancelItemResult[]
}

export interface BatchMarkBookingsPaidInput {
	bookingIds: string[]
	userId: string
	dryRun?: boolean
	maxBatchSize?: number
	concurrency?: number
}

export interface BatchMarkPaidItemResult {
	bookingId: string
	status: 'succeeded' | 'skipped' | 'failed'
	dryRun: boolean
	message: string
	amount?: number
	currency?: string
	invoiceId?: string
	errorCode?: string
}

export interface BatchMarkBookingsPaidResult {
	dryRun: boolean
	totalRequested: number
	succeeded: number
	skipped: number
	failed: number
	totalAmount: number
	currency: string
	results: BatchMarkPaidItemResult[]
}

/**
 * Runs an async worker over items with bounded concurrency while preserving output order.
 */
async function mapWithConcurrency<T, R>(
	items: T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
	const results = new Array<R>(items.length)
	let nextIndex = 0
	const workerCount = Math.max(1, Math.min(concurrency, items.length))

	const workers = Array.from({ length: workerCount }, async () => {
		while (true) {
			const current = nextIndex++
			if (current >= items.length) break
			results[current] = await worker(items[current], current)
		}
	})

	await Promise.all(workers)
	return results
}

function normalizeBatchIds(ids: string[], maxBatchSize: number): string[] {
	if (!Array.isArray(ids)) {
		throw new BookingServiceError('VALIDATION_ERROR', 'bookingIds must be an array')
	}
	const deduped = Array.from(new Set(ids.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)))
	if (deduped.length === 0) {
		throw new BookingServiceError('VALIDATION_ERROR', 'At least one bookingId is required')
	}
	if (deduped.length > maxBatchSize) {
		throw new BookingServiceError(
			'VALIDATION_ERROR',
			`Batch size ${deduped.length} exceeds maximum allowed (${maxBatchSize})`
		)
	}
	return deduped
}

export interface BatchCancelDeps {
	cancelBooking?: (input: CancelBookingInput, supabase: SupabaseClient) => Promise<CancelBookingResult>
}

/**
 * Cancels multiple bookings with bounded concurrency, per-item error isolation,
 * dry-run previews, and refund safety guardrails (allowRefunds defaults to false).
 */
export async function batchCancelBookingsAction(
	input: BatchCancelBookingsInput,
	supabase: SupabaseClient,
	deps?: BatchCancelDeps
): Promise<BatchCancelBookingsResult> {
	const maxBatchSize = input.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE
	const concurrency = input.concurrency ?? DEFAULT_BATCH_CONCURRENCY
	const bookingIds = normalizeBatchIds(input.bookingIds, maxBatchSize)
	const dryRun = Boolean(input.dryRun)
	const sendEmail = Boolean(input.sendEmail)
	const allowRefunds = Boolean(input.allowRefunds)
	const cancelFn = deps?.cancelBooking ?? cancelBookingAction

	const results = await mapWithConcurrency(bookingIds, concurrency, async (bookingId): Promise<BatchCancelItemResult> => {
		try {
			const res = await cancelFn(
				{
					bookingId,
					userId: input.userId,
					sendEmail,
					allowRefund: allowRefunds,
					dryRun
				},
				supabase
			)

			if (res.alreadyCanceled) {
				return {
					bookingId,
					status: 'skipped',
					dryRun,
					message: res.message,
					willRefund: false,
					refundAmount: 0,
					currency: res.currency
				}
			}

			if (dryRun && res.willRefund && !allowRefunds) {
				return {
					bookingId,
					status: 'blocked',
					dryRun: true,
					message: res.message,
					willRefund: true,
					refundAmount: res.refundAmount,
					currency: res.currency,
					willSendEmail: res.willSendEmail,
					errorCode: 'REFUND_REQUIRED'
				}
			}

			return {
				bookingId,
				status: 'succeeded',
				dryRun,
				message: res.message,
				willRefund: res.willRefund,
				refundAmount: res.refundAmount,
				currency: res.currency,
				refundId: res.refundId,
				willSendEmail: res.willSendEmail,
				emailSent: res.emailSent
			}
		} catch (error) {
			if (isBookingServiceError(error) && error.code === 'REFUND_REQUIRED') {
				return {
					bookingId,
					status: 'blocked',
					dryRun,
					message: error.message,
					willRefund: true,
					errorCode: error.code
				}
			}

			return {
				bookingId,
				status: 'failed',
				dryRun,
				message: error instanceof Error ? error.message : 'Unknown error',
				errorCode: isBookingServiceError(error) ? error.code : 'INTERNAL_ERROR'
			}
		}
	})

	let succeeded = 0
	let skipped = 0
	let blocked = 0
	let failed = 0
	let wouldRefundCount = 0
	let totalRefundAmount = 0
	let currency = 'EUR'

	for (const item of results) {
		if (item.currency) currency = item.currency
		if (item.status === 'succeeded') succeeded++
		else if (item.status === 'skipped') skipped++
		else if (item.status === 'blocked') blocked++
		else failed++

		if (item.willRefund && item.status !== 'skipped') {
			wouldRefundCount++
			totalRefundAmount += Number(item.refundAmount || 0)
		}
	}

	return {
		dryRun,
		totalRequested: bookingIds.length,
		succeeded,
		skipped,
		blocked,
		failed,
		wouldRefundCount,
		totalRefundAmount: Math.round(totalRefundAmount * 100) / 100,
		currency,
		results
	}
}

export interface BatchMarkPaidDeps {
	markPaid?: (input: MarkBookingPaidInput, supabase: SupabaseClient) => Promise<MarkBookingPaidResult>
}

/**
 * Marks multiple bookings as paid with bounded concurrency, per-item error isolation,
 * and optional dry-run preview mode.
 */
export async function batchMarkBookingsPaidAction(
	input: BatchMarkBookingsPaidInput,
	supabase: SupabaseClient,
	deps?: BatchMarkPaidDeps
): Promise<BatchMarkBookingsPaidResult> {
	const maxBatchSize = input.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE
	const concurrency = input.concurrency ?? DEFAULT_BATCH_CONCURRENCY
	const bookingIds = normalizeBatchIds(input.bookingIds, maxBatchSize)
	const dryRun = Boolean(input.dryRun)
	const markPaidFn = deps?.markPaid ?? markBookingPaidAction

	const results = await mapWithConcurrency(bookingIds, concurrency, async (bookingId): Promise<BatchMarkPaidItemResult> => {
		try {
			const res = await markPaidFn({ bookingId, userId: input.userId, dryRun }, supabase)
			if (res.alreadyPaid) {
				return {
					bookingId,
					status: 'skipped',
					dryRun,
					message: res.message,
					amount: Number(res.bill?.amount || 0),
					currency: res.bill?.currency || 'EUR'
				}
			}

			return {
				bookingId,
				status: 'succeeded',
				dryRun,
				message: res.message,
				amount: Number(res.bill?.amount || 0),
				currency: res.bill?.currency || 'EUR',
				invoiceId: res.invoiceId
			}
		} catch (error) {
			if (isBookingServiceError(error) && error.code === 'INVALID_STATE' && error.message.includes('already marked as paid')) {
				return {
					bookingId,
					status: 'skipped',
					dryRun,
					message: error.message,
					errorCode: error.code
				}
			}

			return {
				bookingId,
				status: 'failed',
				dryRun,
				message: error instanceof Error ? error.message : 'Unknown error',
				errorCode: isBookingServiceError(error) ? error.code : 'INTERNAL_ERROR'
			}
		}
	})

	let succeeded = 0
	let skipped = 0
	let failed = 0
	let totalAmount = 0
	let currency = 'EUR'

	for (const item of results) {
		if (item.currency) currency = item.currency
		if (item.status === 'succeeded') {
			succeeded++
			totalAmount += Number(item.amount || 0)
		} else if (item.status === 'skipped') {
			skipped++
		} else {
			failed++
		}
	}

	return {
		dryRun,
		totalRequested: bookingIds.length,
		succeeded,
		skipped,
		failed,
		totalAmount: Math.round(totalAmount * 100) / 100,
		currency,
		results
	}
}

export interface BatchMarkBookingsUnpaidInput {
	bookingIds: string[]
	userId: string
	reason?: string
	dryRun?: boolean
	maxBatchSize?: number
	concurrency?: number
}

export interface BatchMarkUnpaidItemResult {
	bookingId: string
	status: 'succeeded' | 'skipped' | 'failed'
	dryRun: boolean
	message: string
	amount?: number
	currency?: string
	willIssueCreditNote?: boolean
	creditNoteId?: string
	rectifiedInvoiceId?: string
	errorCode?: string
}

export interface BatchMarkBookingsUnpaidResult {
	dryRun: boolean
	totalRequested: number
	succeeded: number
	skipped: number
	failed: number
	creditNotesCount: number
	totalAmount: number
	currency: string
	results: BatchMarkUnpaidItemResult[]
}

export interface BatchMarkUnpaidDeps {
	markUnpaid?: (input: MarkBookingUnpaidInput, supabase: SupabaseClient) => Promise<MarkBookingUnpaidResult>
}

/**
 * Marks multiple manually-paid bookings as unpaid with bounded concurrency,
 * per-item error isolation, automatic credit note (factura rectificativa) issuance,
 * and optional dry-run preview mode.
 */
export async function batchMarkBookingsUnpaidAction(
	input: BatchMarkBookingsUnpaidInput,
	supabase: SupabaseClient,
	deps?: BatchMarkUnpaidDeps
): Promise<BatchMarkBookingsUnpaidResult> {
	const maxBatchSize = input.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE
	const concurrency = input.concurrency ?? DEFAULT_BATCH_CONCURRENCY
	const bookingIds = normalizeBatchIds(input.bookingIds, maxBatchSize)
	const dryRun = Boolean(input.dryRun)
	const markUnpaidFn = deps?.markUnpaid ?? markBookingUnpaidAction

	const results = await mapWithConcurrency(
		bookingIds,
		concurrency,
		async (bookingId): Promise<BatchMarkUnpaidItemResult> => {
			try {
				const res = await markUnpaidFn(
					{ bookingId, userId: input.userId, reason: input.reason, dryRun },
					supabase
				)
				if (res.alreadyUnpaid) {
					return {
						bookingId,
						status: 'skipped',
						dryRun,
						message: res.message,
						amount: Number(res.bill?.amount || 0),
						currency: res.bill?.currency || 'EUR',
						willIssueCreditNote: false
					}
				}

				return {
					bookingId,
					status: 'succeeded',
					dryRun,
					message: res.message,
					amount: Number(res.bill?.amount || 0),
					currency: res.bill?.currency || 'EUR',
					willIssueCreditNote: res.willIssueCreditNote,
					creditNoteId: res.creditNoteId,
					rectifiedInvoiceId: res.rectifiedInvoiceId
				}
			} catch (error) {
				if (
					isBookingServiceError(error) &&
					error.code === 'INVALID_STATE' &&
					error.message.includes('already unpaid')
				) {
					return {
						bookingId,
						status: 'skipped',
						dryRun,
						message: error.message,
						errorCode: error.code
					}
				}

				return {
					bookingId,
					status: 'failed',
					dryRun,
					message: error instanceof Error ? error.message : 'Unknown error',
					errorCode: isBookingServiceError(error) ? error.code : 'INTERNAL_ERROR'
				}
			}
		}
	)

	let succeeded = 0
	let skipped = 0
	let failed = 0
	let creditNotesCount = 0
	let totalAmount = 0
	let currency = 'EUR'

	for (const item of results) {
		if (item.currency) currency = item.currency
		if (item.status === 'succeeded') {
			succeeded++
			totalAmount += Number(item.amount || 0)
			if (item.willIssueCreditNote || item.creditNoteId) creditNotesCount++
		} else if (item.status === 'skipped') {
			skipped++
		} else {
			failed++
		}
	}

	return {
		dryRun,
		totalRequested: bookingIds.length,
		succeeded,
		skipped,
		failed,
		creditNotesCount,
		totalAmount: Math.round(totalAmount * 100) / 100,
		currency,
		results
	}
}
