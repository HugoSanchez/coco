import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { markBookingUnpaidAction } from '@/lib/bookings/booking-actions-service'
import { isBookingServiceError } from '@/lib/bookings/errors'
import * as Sentry from '@sentry/nextjs'

/**
 * POST /api/bookings/[id]/mark-unpaid
 *
 * Reverts a manually marked-paid booking's bill to pending and automatically
 * issues a credit note (factura rectificativa) if an invoice was already issued.
 */
export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
	const bookingId = params.id
	try {
		const supabase = createClient()

		const {
			data: { user },
			error: authError
		} = await supabase.auth.getUser()

		if (authError || !user) {
			Sentry.captureMessage('bookings:mark-unpaid unauthorized', {
				level: 'warning',
				tags: { component: 'api:bookings' },
				extra: { bookingId }
			})
			return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
		}

		let reason: string | undefined
		try {
			if (request.headers.get('content-type')?.includes('application/json')) {
				const body = await request.json()
				reason = typeof body?.reason === 'string' ? body.reason : undefined
			}
		} catch {
			// Body is optional
		}

		const result = await markBookingUnpaidAction({ bookingId, userId: user.id, reason }, supabase)

		return NextResponse.json({
			success: true,
			message: result.message,
			booking: result.booking,
			bill: result.bill,
			creditNoteId: result.creditNoteId,
			rectifiedInvoiceId: result.rectifiedInvoiceId
		})
	} catch (error) {
		if (isBookingServiceError(error)) {
			Sentry.captureMessage(`bookings:mark-unpaid ${error.code.toLowerCase()}`, {
				level: 'warning',
				tags: { component: 'api:bookings' },
				extra: { bookingId, message: error.message }
			})
			return NextResponse.json({ error: error.message }, { status: error.statusCode })
		}

		console.error('Mark as unpaid error:', error)
		Sentry.captureException(error, {
			tags: { component: 'api:bookings', method: 'mark-unpaid' },
			extra: { bookingId }
		})
		return NextResponse.json(
			{
				error: 'Failed to mark as unpaid',
				details: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		)
	}
}
