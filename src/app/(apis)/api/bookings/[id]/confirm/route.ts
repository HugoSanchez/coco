import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { confirmBookingAction } from '@/lib/bookings/booking-actions-service'
import { isBookingServiceError } from '@/lib/bookings/errors'
import * as Sentry from '@sentry/nextjs'

/**
 * POST /api/bookings/[id]/confirm
 *
 * Manually confirms a pending booking via the shared booking-actions domain service.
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
			Sentry.captureMessage('bookings:confirm unauthorized', {
				level: 'warning',
				tags: { component: 'api:bookings' },
				extra: { bookingId }
			})
			return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
		}

		const result = await confirmBookingAction({ bookingId, userId: user.id }, supabase)

		if (result.calendarWarning) {
			Sentry.captureMessage(
				result.calendarWarning === 'no_pending_event'
					? 'bookings:confirm no_pending_event'
					: 'bookings:confirm calendar_update_failed',
				{
					level: 'warning',
					tags: { component: 'api:bookings' },
					extra: { bookingId, warning: result.calendarWarning }
				}
			)
		}

		return NextResponse.json({
			success: true,
			message: result.message,
			booking: result.booking
		})
	} catch (error) {
		if (isBookingServiceError(error)) {
			Sentry.captureMessage(`bookings:confirm ${error.code.toLowerCase()}`, {
				level: 'warning',
				tags: { component: 'api:bookings' },
				extra: { bookingId, message: error.message }
			})
			return NextResponse.json({ error: error.message }, { status: error.statusCode })
		}

		console.error('Booking confirmation error:', error)
		Sentry.captureException(error, {
			tags: { component: 'api:bookings', method: 'confirm' },
			extra: { bookingId }
		})
		return NextResponse.json(
			{
				error: 'Failed to confirm booking',
				details: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		)
	}
}
