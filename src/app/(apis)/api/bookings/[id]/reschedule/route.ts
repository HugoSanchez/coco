import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { rescheduleBookingAction } from '@/lib/bookings/booking-actions-service'
import { isBookingServiceError } from '@/lib/bookings/errors'
import * as Sentry from '@sentry/nextjs'

export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
	const bookingId = params.id
	try {
		const supabase = createClient()

		const {
			data: { user },
			error: authError
		} = await supabase.auth.getUser()

		if (authError || !user) {
			Sentry.captureMessage('bookings:reschedule unauthorized', {
				level: 'warning',
				tags: { component: 'api:bookings' },
				extra: { bookingId }
			})
			return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
		}

		const { newStartTime, newEndTime } = await request.json()

		const result = await rescheduleBookingAction(
			{
				bookingId,
				userId: user.id,
				newStartTime,
				newEndTime
			},
			supabase
		)

		if (!result.calendarUpdateSuccess) {
			Sentry.captureMessage('bookings:reschedule calendar_update_failed', {
				level: 'warning',
				tags: { component: 'api:bookings' },
				extra: { bookingId }
			})
			return NextResponse.json({
				success: true,
				message: result.message,
				booking: result.booking,
				warning: result.warning,
				calendarError: result.calendarError
			})
		}

		return NextResponse.json({
			success: true,
			message: result.message,
			booking: result.booking
		})
	} catch (error) {
		if (isBookingServiceError(error)) {
			Sentry.captureMessage(`bookings:reschedule ${error.code.toLowerCase()}`, {
				level: 'warning',
				tags: { component: 'api:bookings' },
				extra: { bookingId, message: error.message }
			})
			return NextResponse.json({ error: error.message }, { status: error.statusCode })
		}

		console.error('Error in reschedule API:', error)
		Sentry.captureException(error, {
			tags: { component: 'api:bookings', method: 'reschedule' },
			extra: { bookingId }
		})
		return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
	}
}
