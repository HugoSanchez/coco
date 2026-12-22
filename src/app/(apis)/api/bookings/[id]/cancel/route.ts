import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { cancelBookingAction } from '@/lib/bookings/booking-actions-service'
import { isBookingServiceError } from '@/lib/bookings/errors'

/**
 * POST /api/bookings/[id]/cancel
 *
 * Cancels a booking via the shared booking-actions domain service.
 */
export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
	try {
		const supabase = createClient()

		const {
			data: { user },
			error: authError
		} = await supabase.auth.getUser()

		if (authError || !user) {
			return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
		}

		let sendEmailPreference = false
		try {
			if (request.headers.get('content-type')?.includes('application/json')) {
				const body = await request.json()
				sendEmailPreference = Boolean(body?.sendEmail)
			}
		} catch (parseError) {
			console.warn('Failed to parse cancellation request body:', parseError)
		}

		const result = await cancelBookingAction(
			{
				bookingId: params.id,
				userId: user.id,
				sendEmail: sendEmailPreference,
				allowRefund: true
			},
			supabase
		)

		if (result.alreadyCanceled) {
			return NextResponse.json({
				success: true,
				message: result.message,
				booking: { id: result.booking.id, status: 'canceled' },
				willRefund: result.willRefund
			})
		}

		return NextResponse.json({
			success: true,
			message: result.message,
			booking: {
				id: result.booking.id,
				status: 'canceled',
				wasReservation: result.booking.wasReservation
			},
			willRefund: result.willRefund,
			refundId: result.refundId,
			emailSent: result.emailSent
		})
	} catch (error) {
		if (isBookingServiceError(error)) {
			return NextResponse.json(
				error.details ? { error: error.message, details: error.details } : { error: error.message },
				{ status: error.statusCode }
			)
		}

		console.error('Booking cancellation error:', error)
		return NextResponse.json(
			{
				error: 'Failed to cancel booking',
				details: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		)
	}
}
