import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { markBookingPaidAction } from '@/lib/bookings/booking-actions-service'
import { isBookingServiceError } from '@/lib/bookings/errors'
import * as Sentry from '@sentry/nextjs'

/**
 * POST /api/bookings/[id]/mark-paid
 *
 * Manually marks a booking's bill as paid and ensures an invoice is issued.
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
			Sentry.captureMessage('bookings:mark-paid unauthorized', {
				level: 'warning',
				tags: { component: 'api:bookings' },
				extra: { bookingId }
			})
			return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
		}

		const result = await markBookingPaidAction({ bookingId, userId: user.id }, supabase)

		if (result.invoiceError) {
			Sentry.captureException(result.invoiceError, {
				tags: { component: 'api:bookings', method: 'mark-paid', stage: 'ensure_invoice' },
				extra: { bookingId, billId: result.bill?.id }
			})
		}

		return NextResponse.json({
			success: true,
			message: result.message,
			booking: result.booking
		})
	} catch (error) {
		if (isBookingServiceError(error)) {
			Sentry.captureMessage(`bookings:mark-paid ${error.code.toLowerCase()}`, {
				level: 'warning',
				tags: { component: 'api:bookings' },
				extra: { bookingId, message: error.message }
			})
			return NextResponse.json({ error: error.message }, { status: error.statusCode })
		}

		console.error('Mark as paid error:', error)
		Sentry.captureException(error, {
			tags: { component: 'api:bookings', method: 'mark-paid' },
			extra: { bookingId }
		})
		return NextResponse.json(
			{
				error: 'Failed to mark as paid',
				details: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		)
	}
}
