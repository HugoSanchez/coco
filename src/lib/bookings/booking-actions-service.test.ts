import test from 'node:test'
import assert from 'node:assert/strict'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
	cancelBookingAction,
	markBookingPaidAction,
	rescheduleBookingAction,
	confirmBookingAction,
	archiveBookingAction,
	unarchiveBookingAction
} from '@/lib/bookings/booking-actions-service'
import { cancelBookingSeriesAction } from '@/lib/bookings/booking-series-service'
import { BookingServiceError } from '@/lib/bookings/errors'

type TableRows = Record<string, any[]>

/**
 * Minimal in-memory Supabase query stub for testing ownership, validation,
 * dry-run previews, and idempotency without hitting a live database.
 */
function createFakeSupabase(tables: TableRows) {
	const writes: Array<{ table: string; op: string; payload?: any }> = []

	const client = {
		from(table: string) {
			const filters: Array<(row: any) => boolean> = []
			let pendingOp: 'select' | 'update' | 'insert' | 'delete' = 'select'
			let updatePayload: any = null

			const execute = () => {
				const rows = (tables[table] || []).filter((row) => filters.every((fn) => fn(row)))
				if (pendingOp === 'update') {
					writes.push({ table, op: 'update', payload: updatePayload })
					for (const row of rows) {
						Object.assign(row, updatePayload)
					}
				}
				return rows
			}

			const builder: any = {
				select() {
					return builder
				},
				update(payload: any) {
					pendingOp = 'update'
					updatePayload = payload
					return builder
				},
				eq(col: string, val: any) {
					filters.push((row) => row[col] === val)
					return builder
				},
				neq(col: string, val: any) {
					filters.push((row) => row[col] !== val)
					return builder
				},
				is(col: string, val: any) {
					filters.push((row) => (val === null ? row[col] == null : row[col] === val))
					return builder
				},
				order() {
					return builder
				},
				limit() {
					return builder
				},
				single() {
					const rows = execute()
					if (rows.length === 0) {
						return Promise.resolve({ data: null, error: { code: 'PGRST116', message: 'Not found' } })
					}
					return Promise.resolve({ data: rows[0], error: null })
				},
				then(resolve: any, reject: any) {
					return Promise.resolve({ data: execute(), error: null }).then(resolve, reject)
				}
			}

			return builder
		}
	}

	return { supabase: client as unknown as SupabaseClient, writes }
}

test('cancelBookingAction enforces ownership and supports zero-write dryRun', async () => {
	const { supabase, writes } = createFakeSupabase({
		bookings: [
			{
				id: 'b-1',
				user_id: 'owner-1',
				client_id: 'c-1',
				start_time: '2026-12-28T10:00:00.000Z',
				end_time: '2026-12-28T11:00:00.000Z',
				status: 'scheduled',
				series_id: null,
				client: { id: 'c-1', name: 'Lucia', email: 'lucia@example.com' }
			}
		],
		bills: [
			{
				id: 'bill-1',
				booking_id: 'b-1',
				user_id: 'owner-1',
				status: 'paid',
				amount: 70,
				currency: 'EUR',
				client_email: 'lucia@example.com',
				client_name: 'Lucia'
			}
		]
	})

	await assert.rejects(
		() => cancelBookingAction({ bookingId: 'b-1', userId: 'other-user' }, supabase),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'FORBIDDEN'
	)

	await assert.rejects(
		() => cancelBookingAction({ bookingId: 'does-not-exist', userId: 'owner-1' }, supabase),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'NOT_FOUND'
	)

	// Dry-run returns full refund impact without any writes
	const preview = await cancelBookingAction(
		{ bookingId: 'b-1', userId: 'owner-1', dryRun: true, allowRefund: false },
		supabase
	)
	assert.equal(preview.dryRun, true)
	assert.equal(preview.willRefund, true)
	assert.equal(preview.refundAmount, 70)
	assert.equal(preview.willSendEmail, true)
	assert.equal(writes.length, 0)

	// Live call with allowRefund: false blocks before writing
	await assert.rejects(
		() => cancelBookingAction({ bookingId: 'b-1', userId: 'owner-1', allowRefund: false }, supabase),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'REFUND_REQUIRED' && err.statusCode === 409
	)
	assert.equal(writes.length, 0)
})

test('cancelBookingAction is idempotent when booking is already canceled', async () => {
	const { supabase, writes } = createFakeSupabase({
		bookings: [
			{
				id: 'b-2',
				user_id: 'owner-1',
				client_id: 'c-1',
				start_time: '2026-12-28T10:00:00.000Z',
				status: 'canceled',
				series_id: null
			}
		],
		bills: []
	})

	const res = await cancelBookingAction({ bookingId: 'b-2', userId: 'owner-1' }, supabase)
	assert.equal(res.alreadyCanceled, true)
	assert.equal(writes.length, 0)
})

test('markBookingPaidAction rejects missing bills, rejects already-paid bills, and supports dryRun', async () => {
	const { supabase, writes } = createFakeSupabase({
		bookings: [
			{ id: 'b-no-bill', user_id: 'owner-1', status: 'scheduled' },
			{ id: 'b-paid', user_id: 'owner-1', status: 'scheduled' },
			{ id: 'b-unpaid', user_id: 'owner-1', status: 'scheduled' }
		],
		bills: [
			{ id: 'bill-paid', booking_id: 'b-paid', status: 'paid', amount: 50, currency: 'EUR' },
			{ id: 'bill-unpaid', booking_id: 'b-unpaid', status: 'pending', amount: 60, currency: 'EUR' }
		]
	})

	await assert.rejects(
		() => markBookingPaidAction({ bookingId: 'b-no-bill', userId: 'owner-1' }, supabase),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'NOT_FOUND'
	)

	await assert.rejects(
		() => markBookingPaidAction({ bookingId: 'b-paid', userId: 'owner-1' }, supabase),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'INVALID_STATE'
	)

	const preview = await markBookingPaidAction({ bookingId: 'b-unpaid', userId: 'owner-1', dryRun: true }, supabase)
	assert.equal(preview.dryRun, true)
	assert.equal(preview.alreadyPaid, false)
	assert.equal(preview.bill.amount, 60)
	assert.equal(writes.length, 0)
})

test('rescheduleBookingAction and confirmBookingAction enforce validation and state transitions', async () => {
	const { supabase } = createFakeSupabase({
		bookings: [
			{ id: 'b-canceled', user_id: 'owner-1', status: 'canceled' },
			{ id: 'b-scheduled', user_id: 'owner-1', status: 'scheduled' }
		]
	})

	await assert.rejects(
		() =>
			rescheduleBookingAction(
				{
					bookingId: 'b-scheduled',
					userId: 'owner-1',
					newStartTime: '2026-12-28T11:00:00.000Z',
					newEndTime: '2026-12-28T10:00:00.000Z'
				},
				supabase
			),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'VALIDATION_ERROR'
	)

	await assert.rejects(
		() =>
			rescheduleBookingAction(
				{
					bookingId: 'b-canceled',
					userId: 'owner-1',
					newStartTime: '2026-12-28T10:00:00.000Z',
					newEndTime: '2026-12-28T11:00:00.000Z'
				},
				supabase
			),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'INVALID_STATE'
	)

	await assert.rejects(
		() => confirmBookingAction({ bookingId: 'b-scheduled', userId: 'owner-1' }, supabase),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'INVALID_STATE'
	)
})

test('archiveBookingAction, unarchiveBookingAction, and cancelBookingSeriesAction enforce ownership', async () => {
	const { supabase } = createFakeSupabase({
		bookings: [
			{ id: 'b-1', user_id: 'owner-1', archived_at: null },
			{ id: 'b-2', user_id: 'owner-1', archived_at: '2026-12-01T00:00:00Z' }
		],
		booking_series: [{ id: 'series-1', user_id: 'owner-1', status: 'active' }]
	})

	await assert.rejects(
		() => archiveBookingAction({ bookingId: 'b-1', userId: 'intruder' }, supabase),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'FORBIDDEN'
	)

	await assert.rejects(
		() => unarchiveBookingAction({ bookingId: 'b-2', userId: 'intruder' }, supabase),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'FORBIDDEN'
	)

	await assert.rejects(
		() => cancelBookingSeriesAction({ seriesId: 'series-1', userId: 'intruder' }, supabase),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'FORBIDDEN'
	)
})
