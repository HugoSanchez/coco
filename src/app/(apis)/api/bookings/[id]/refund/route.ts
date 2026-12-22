import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { refundBookingAction } from '@/lib/bookings/booking-actions-service'
import { isBookingServiceError } from '@/lib/bookings/errors'
import * as Sentry from '@sentry/nextjs'

/**
 * POST /api/bookings/[id]/refund
 *
 * Processes a full refund for a booking payment via the shared booking-actions domain service.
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
			Sentry.captureMessage('bookings:refund unauthorized', {
				level: 'warning',
				tags: { component: 'api:bookings' },
				extra: { bookingId }
			})
			return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
		}

		let refundReason: string | undefined
		try {
			const body = await request.json()
			refundReason = body?.reason
		} catch {
			// Body is optional
		}

		const result = await refundBookingAction({ bookingId, userId: user.id, reason: refundReason }, supabase)

		return NextResponse.json({
			success: true,
			message: result.message,
			refund: result.refund
		})
	} catch (error) {
		if (isBookingServiceError(error)) {
			if (error.statusCode >= 500) {
				Sentry.captureException(new Error('bookings:refund failed'), {
					tags: { component: 'api:bookings' },
					extra: { bookingId, error: error.details || error.message }
				})
			} else {
				Sentry.captureMessage(`bookings:refund ${error.code.toLowerCase()}`, {
					level: 'warning',
					tags: { component: 'api:bookings' },
					extra: { bookingId, message: error.message }
				})
			}
			return NextResponse.json(
				error.details ? { error: error.message, details: error.details } : { error: error.message },
				{ status: error.statusCode }
			)
		}

		console.error('Booking refund error:', error)
		Sentry.captureException(error, {
			tags: { component: 'api:bookings', method: 'refund' },
			extra: { bookingId }
		})
		return NextResponse.json(
			{
				error: 'Failed to process refund',
				details: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		)
	}
}
