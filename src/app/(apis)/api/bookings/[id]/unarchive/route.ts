import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { unarchiveBookingAction } from '@/lib/bookings/booking-actions-service'
import { isBookingServiceError } from '@/lib/bookings/errors'

/**
 * POST /api/bookings/[id]/unarchive
 * Removes archive flag so the booking reappears in default views.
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

		const result = await unarchiveBookingAction({ bookingId: params.id, userId: user.id }, supabase)
		return NextResponse.json(result)
	} catch (error) {
		if (isBookingServiceError(error)) {
			return NextResponse.json({ error: error.message }, { status: error.statusCode })
		}

		console.error('Unarchive booking error', error)
		return NextResponse.json(
			{ success: false, error: error instanceof Error ? error.message : 'Unknown error' },
			{ status: 500 }
		)
	}
}
