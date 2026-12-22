import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import {
	createBookingSeriesAction,
	type SeriesBillingPolicy
} from '@/lib/bookings/booking-series-service'
import { isBookingServiceError } from '@/lib/bookings/errors'

export const dynamic = 'force-dynamic'

type CreateSeriesPayload = {
	user_id?: string
	client_id: string
	timezone: string
	dtstart_local: string
	duration_min: number
	rule: { interval_weeks: 1 | 2; by_weekday: 0 | 1 | 2 | 3 | 4 | 5 | 6 }
	billing_policy: SeriesBillingPolicy
	amount: number
	currency?: 'EUR'
	mode?: 'online' | 'in_person'
	location_text?: string | null
	consultation_type?: 'first' | 'followup'
	max_occurrences?: number
	suppress_calendar_notifications?: boolean
}

/**
 * POST /api/booking-series/create
 * Creates a recurring booking series for the authenticated practitioner.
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

		const body = (await req.json()) as CreateSeriesPayload

		// Reject spoofing another practitioner's user_id if provided in legacy payloads
		if (body?.user_id && body.user_id !== user.id) {
			return NextResponse.json({ error: 'Unauthorized' }, { status: 403 })
		}

		const result = await createBookingSeriesAction(
			{
				userId: user.id,
				clientId: body?.client_id,
				timezone: body?.timezone,
				dtstartLocal: body?.dtstart_local,
				durationMin: body?.duration_min,
				rule: body?.rule
					? {
							intervalWeeks: body.rule.interval_weeks,
							byWeekday: body.rule.by_weekday
						}
					: (undefined as any),
				billingPolicy: body?.billing_policy,
				amount: body?.amount,
				currency: body?.currency,
				mode: body?.mode,
				locationText: body?.location_text,
				consultationType: body?.consultation_type,
				maxOccurrences: body?.max_occurrences,
				suppressCalendarNotifications: body?.suppress_calendar_notifications
			},
			supabase
		)

		return NextResponse.json(result)
	} catch (error: any) {
		if (isBookingServiceError(error)) {
			return NextResponse.json({ error: error.message }, { status: error.statusCode })
		}
		console.error('booking-series/create error', error)
		return NextResponse.json({ error: error?.message || 'unknown_error' }, { status: 500 })
	}
}
