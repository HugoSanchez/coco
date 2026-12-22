import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { cancelBookingSeriesAction } from '@/lib/bookings/booking-series-service'
import { isBookingServiceError } from '@/lib/bookings/errors'

export const dynamic = 'force-dynamic'

type CancelSeriesPayload = {
	series_id: string
	until_local?: string | null
	cancel_future?: boolean
	delete_future?: boolean
}

/**
 * POST /api/booking-series/cancel
 * Ends a recurring booking series owned by the authenticated practitioner.
 */
export async function POST(req: Request) {
	try {
		const supabase = createClient()
		const {
			data: { user },
			error: authError
		} = await supabase.auth.getUser()

		if (authError || !user) {
			return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
		}

		const body = (await req.json()) as CancelSeriesPayload

		const result = await cancelBookingSeriesAction(
			{
				seriesId: body?.series_id,
				userId: user.id,
				untilLocal: body?.until_local,
				cancelFuture: body?.cancel_future,
				deleteFuture: body?.delete_future
			},
			supabase
		)

		return NextResponse.json(result)
	} catch (error: any) {
		if (isBookingServiceError(error)) {
			return NextResponse.json({ error: error.message }, { status: error.statusCode })
		}
		console.error('booking-series/cancel error', error)
		return NextResponse.json({ error: error?.message || 'unknown_error' }, { status: 500 })
	}
}
