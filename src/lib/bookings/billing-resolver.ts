import type { SupabaseClient } from '@supabase/supabase-js'
import {
	getClientBillingSettings,
	getUserDefaultBillingSettings,
	type BillingSettings
} from '@/lib/db/billing-settings'
import { hasAnyNonCanceledBookings } from '@/lib/db/bookings'
import { getClientById, type Client } from '@/lib/db/clients'
import { getProfileById, type Profile } from '@/lib/db/profiles'
import type { BillingInput } from '@/lib/bookings/booking-orchestration-service'
import { BookingServiceError } from '@/lib/bookings/errors'

export interface ResolveBookingDefaultsInput {
	userId: string
	clientId: string
	consultationType?: 'first' | 'followup'
	overrides?: {
		amount?: number
		billingType?: 'per_booking' | 'monthly'
		paymentEmailLeadHours?: number | null
		suppressEmail?: boolean
		mode?: 'online' | 'in_person'
		locationText?: string | null
		durationMin?: number
	}
}

export interface ResolvedBookingDefaults {
	consultationType: 'first' | 'followup'
	priceSource: 'override' | 'first' | 'client' | 'default'
	billing: BillingInput
	mode: 'online' | 'in_person'
	locationText: string | null
	durationMin: number
	client: Client
	profile: Profile | null
}

export interface DeriveResolvedBillingInput {
	clientSettings: BillingSettings | null
	userDefault: BillingSettings | null
	hasPreviousNonCanceledBookings: boolean
	requestedConsultationType?: 'first' | 'followup'
	overrides?: ResolveBookingDefaultsInput['overrides']
}

export interface DerivedBillingResolution {
	consultationType: 'first' | 'followup'
	priceSource: 'override' | 'first' | 'client' | 'default'
	billing: BillingInput
	durationMin: number
}

/**
 * Pure resolution helper matching BookingForm's billing hierarchy:
 * 1. Explicit overrides (if provided)
 * 2. First consultation price (when client has no prior non-canceled bookings and first_consultation_amount is set)
 * 3. Client-specific billing_settings
 * 4. Practitioner default billing_settings
 */
export function deriveResolvedBilling(input: DeriveResolvedBillingInput): DerivedBillingResolution {
	const {
		clientSettings,
		userDefault,
		hasPreviousNonCanceledBookings,
		requestedConsultationType,
		overrides
	} = input

	const firstAmount =
		userDefault?.first_consultation_amount != null ? Number(userDefault.first_consultation_amount) : null
	const clientAmount = clientSettings?.billing_amount != null ? Number(clientSettings.billing_amount) : null
	const defaultAmount = Number(userDefault?.billing_amount ?? 0)

	const eligibleForFirst = !hasPreviousNonCanceledBookings && firstAmount != null
	const consultationType: 'first' | 'followup' =
		requestedConsultationType ?? (eligibleForFirst ? 'first' : 'followup')

	let amount: number
	let priceSource: DerivedBillingResolution['priceSource']
	if (overrides?.amount !== undefined) {
		amount = Math.round(Number(overrides.amount) * 100) / 100
		priceSource = 'override'
	} else if (consultationType === 'first' && firstAmount != null) {
		amount = firstAmount
		priceSource = 'first'
	} else if (clientAmount != null) {
		amount = clientAmount
		priceSource = 'client'
	} else {
		amount = defaultAmount
		priceSource = 'default'
	}

	if (Number.isNaN(amount) || amount < 0) {
		throw new BookingServiceError('VALIDATION_ERROR', 'Resolved billing amount must be >= 0')
	}

	const effectiveSettingsType = clientSettings?.billing_type ?? userDefault?.billing_type ?? 'in-advance'
	const billingType: 'per_booking' | 'monthly' =
		overrides?.billingType ?? (effectiveSettingsType === 'monthly' ? 'monthly' : 'per_booking')

	const suppressEmail =
		overrides?.suppressEmail !== undefined
			? overrides.suppressEmail
			: Boolean(clientSettings?.suppress_email ?? userDefault?.suppress_email ?? false)

	let paymentEmailLeadHours: number | null = null
	if (billingType === 'per_booking' && !suppressEmail) {
		if (overrides?.paymentEmailLeadHours !== undefined) {
			paymentEmailLeadHours = overrides.paymentEmailLeadHours
		} else {
			const leadRaw =
				clientSettings?.payment_email_lead_hours ?? userDefault?.payment_email_lead_hours ?? null
			if (leadRaw != null && !Number.isNaN(Number(leadRaw))) {
				paymentEmailLeadHours = Math.trunc(Number(leadRaw))
			} else if (effectiveSettingsType === 'right-after') {
				paymentEmailLeadHours = -1
			} else {
				paymentEmailLeadHours = 0
			}
		}
	}

	const defaultFollowupDuration =
		userDefault?.meeting_duration_min != null ? Number(userDefault.meeting_duration_min) : 60
	const defaultFirstDuration =
		userDefault?.first_meeting_duration_min != null ? Number(userDefault.first_meeting_duration_min) : null

	const durationMin =
		overrides?.durationMin ??
		(consultationType === 'first' && defaultFirstDuration != null
			? defaultFirstDuration
			: defaultFollowupDuration)

	return {
		consultationType,
		priceSource,
		billing: {
			type: billingType,
			amount,
			currency: 'EUR',
			paymentEmailLeadHours,
			suppressEmail
		},
		durationMin
	}
}

/**
 * Loads practitioner/client settings from Supabase and resolves the complete
 * billing, appointment mode, location, and duration defaults for a booking.
 * Intended for server-side callers (REST APIs, MCP tools, background jobs).
 */
export async function resolveBookingBillingDefaults(
	input: ResolveBookingDefaultsInput,
	supabase: SupabaseClient
): Promise<ResolvedBookingDefaults> {
	const { userId, clientId, consultationType, overrides } = input

	const [client, profile, clientSettings, userDefault, hasPreviousNonCanceledBookings] = await Promise.all([
		getClientById(clientId, supabase),
		getProfileById(userId, supabase),
		getClientBillingSettings(userId, clientId, supabase),
		getUserDefaultBillingSettings(userId, supabase),
		hasAnyNonCanceledBookings(userId, clientId, supabase)
	])

	if (!client) {
		throw new BookingServiceError('NOT_FOUND', `Client not found: ${clientId}`)
	}
	if (client.user_id !== userId) {
		throw new BookingServiceError('FORBIDDEN', 'Unauthorized')
	}

	const derived = deriveResolvedBilling({
		clientSettings,
		userDefault,
		hasPreviousNonCanceledBookings,
		requestedConsultationType: consultationType,
		overrides
	})

	const mode: 'online' | 'in_person' =
		overrides?.mode ??
		(client.default_booking_mode === 'in_person' || client.default_booking_mode === 'online'
			? client.default_booking_mode
			: profile?.default_booking_mode === 'in_person'
				? 'in_person'
				: 'online')

	const locationText =
		mode === 'in_person'
			? overrides?.locationText !== undefined
				? overrides.locationText
				: profile?.default_in_person_location_text ?? null
			: null

	return {
		...derived,
		mode,
		locationText,
		client,
		profile
	}
}
