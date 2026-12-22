import test from 'node:test'
import assert from 'node:assert/strict'
import { deriveResolvedBilling } from '@/lib/bookings/billing-resolver'
import { BookingServiceError } from '@/lib/bookings/errors'
import type { BillingSettings } from '@/lib/db/billing-settings'

function makeSettings(overrides: Partial<BillingSettings> = {}): BillingSettings {
	return {
		id: 'bs-1',
		user_id: 'user-1',
		client_id: null,
		booking_id: null,
		billing_type: 'in-advance',
		billing_amount: 60,
		currency: 'EUR',
		is_default: true,
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z',
		first_consultation_amount: null,
		meeting_duration_min: 50,
		first_meeting_duration_min: null,
		payment_email_lead_hours: 24,
		vat_rate_percent: null,
		suppress_email: false,
		...overrides
	}
}

test('defaults to first consultation pricing and duration when client has no prior bookings', () => {
	const result = deriveResolvedBilling({
		clientSettings: null,
		userDefault: makeSettings({
			billing_amount: 60,
			first_consultation_amount: 45,
			meeting_duration_min: 50,
			first_meeting_duration_min: 75
		}),
		hasPreviousNonCanceledBookings: false
	})

	assert.equal(result.consultationType, 'first')
	assert.equal(result.priceSource, 'first')
	assert.equal(result.billing.amount, 45)
	assert.equal(result.billing.type, 'per_booking')
	assert.equal(result.billing.paymentEmailLeadHours, 24)
	assert.equal(result.billing.suppressEmail, false)
	assert.equal(result.durationMin, 75)
})

test('uses client-specific settings over user defaults for follow-up bookings', () => {
	const result = deriveResolvedBilling({
		clientSettings: makeSettings({
			client_id: 'client-1',
			is_default: false,
			billing_amount: 80,
			billing_type: 'monthly',
			payment_email_lead_hours: null
		}),
		userDefault: makeSettings({
			billing_amount: 60,
			first_consultation_amount: 45
		}),
		hasPreviousNonCanceledBookings: true
	})

	assert.equal(result.consultationType, 'followup')
	assert.equal(result.priceSource, 'client')
	assert.equal(result.billing.amount, 80)
	assert.equal(result.billing.type, 'monthly')
	assert.equal(result.billing.paymentEmailLeadHours, null)
})

test('derives -1 lead hours for right-after billing when lead hours is unset', () => {
	const result = deriveResolvedBilling({
		clientSettings: null,
		userDefault: makeSettings({
			billing_type: 'right-after',
			payment_email_lead_hours: null
		}),
		hasPreviousNonCanceledBookings: true
	})

	assert.equal(result.billing.type, 'per_booking')
	assert.equal(result.billing.paymentEmailLeadHours, -1)
})

test('suppressEmail clears paymentEmailLeadHours and explicit overrides win', () => {
	const result = deriveResolvedBilling({
		clientSettings: makeSettings({
			client_id: 'client-1',
			is_default: false,
			billing_amount: 70,
			suppress_email: false
		}),
		userDefault: makeSettings({ billing_amount: 60 }),
		hasPreviousNonCanceledBookings: true,
		overrides: {
			amount: 55.555,
			suppressEmail: true,
			durationMin: 90
		}
	})

	assert.equal(result.priceSource, 'override')
	assert.equal(result.billing.amount, 55.56)
	assert.equal(result.billing.suppressEmail, true)
	assert.equal(result.billing.paymentEmailLeadHours, null)
	assert.equal(result.durationMin, 90)
})

test('rejects negative override amounts with VALIDATION_ERROR', () => {
	assert.throws(
		() =>
			deriveResolvedBilling({
				clientSettings: null,
				userDefault: makeSettings(),
				hasPreviousNonCanceledBookings: true,
				overrides: { amount: -10 }
			}),
		(err: unknown) => err instanceof BookingServiceError && err.code === 'VALIDATION_ERROR'
	)
})
