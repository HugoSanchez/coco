/**
 * Client Database Operations
 *
 * This module handles all database operations related to clients, including:
 * - Creating clients with optional billing settings
 * - Retrieving clients for a user
 * - Managing client-specific billing configurations
 *
 * The client system supports a flexible billing hierarchy:
 * - Clients can exist without any billing settings
 * - Clients can have specific billing settings that override user defaults
 * - Billing settings are stored separately in the billing_settings table
 */

import { Tables } from '@/types/database.types'
import { createLazyClient as createSupabaseClient } from '@/lib/supabase/client'
import { type BillingType, getClientBillingSettings } from '@/lib/db/billing-settings'
import type { SupabaseClient } from '@supabase/supabase-js'
const supabase = createSupabaseClient()

/**
 * Type alias for the Client table row structure
 * Provides type safety for client data operations
 */
export type Client = Tables<'clients'>

/**
 * Utility function to get the full name of a client
 * Combines first name and last name with proper spacing
 *
 * @param client - The client object with name and last_name properties
 * @returns string - The full name (e.g., "John Doe" or just "John" if no last name)
 */
export function getClientFullName(
	client: {
		name: string
		last_name?: string | null
	} | null
): string {
	if (!client) {
		return 'Cliente no encontrado'
	}
	if (!client.last_name) {
		return client.name
	}
	return `${client.name} ${client.last_name}`.trim()
}

/**
 * Retrieves all clients for a specific user, ordered by creation date (newest first)
 *
 * @param userId - The UUID of the user whose clients to fetch
 * @returns Promise<Client[]> - Array of client objects
 * @throws Error if database operation fails
 */
export async function getClientsForUser(
	userId: string,
	supabaseClient?: SupabaseClient
): Promise<Client[]> {
	const client = supabaseClient || supabase
	const { data, error } = await client
		.from('clients')
		.select('*')
		.eq('user_id', userId)
		.order('created_at', { ascending: false })
	if (error) throw error
	return data || []
}

/**
 * Retrieves a specific client by ID
 *
 * @param clientId - The UUID of the client to retrieve
 * @param supabaseClient - Optional SupabaseClient instance
 * @returns Promise<Client | null> - The client object or null if not found
 * @throws Error if database operation fails
 */
export async function getClientById(clientId: string, supabaseClient?: SupabaseClient): Promise<Client | null> {
	// Use provided client or fall back to default
	const client = supabaseClient || supabase

	const { data, error } = await client.from('clients').select('*').eq('id', clientId).single()

	if (error) {
		if (error.code === 'PGRST116') return null // Not found
		throw error
	}
	return data
}

/**
 * Interface for client creation payload
 * Contains only the essential client information (no billing data)
 *
 * @interface CreateClientPayload
 * @property user_id - UUID of the user who owns this client
 * @property name - First name of the client
 * @property last_name - Last name of the client (optional)
 * @property email - Contact email for the client
 * @property description - Optional notes about the client
 * @property phone - Client phone number (optional)
 * @property national_id - Client national ID (e.g., DNI, SSN, NIN) (optional)
 * @property date_of_birth - Client date of birth (optional)
 * @property address - Client address (optional)
 */
export interface CreateClientPayload {
	user_id: string
	name: string
	last_name?: string | null
	email: string
	description?: string | null
	phone?: string | null
	national_id?: string | null
	date_of_birth?: string | null
	address?: string | null
	default_booking_mode?: 'online' | 'in_person' | null
}

/**
 * Interface for client-specific billing settings
 * Used when creating billing settings that are tied to a specific client
 *
 * @interface ClientBillingSettingsPayload
 * @property user_id - UUID of the user (for data isolation)
 * @property client_id - UUID of the client these settings apply to
 * @property billing_amount - Amount to charge per consultation
 * @property billing_type - Type of billing: 'in-advance', 'right-after', or 'monthly'
 * @property currency - Currency code (defaults to 'EUR')
 */
export interface ClientBillingSettingsPayload {
	user_id: string
	client_id: string
	billing_amount?: number | null
	billing_type: string
	currency?: string
	payment_email_lead_hours?: number | null
	vat_rate_percent?: number | null
	suppress_email?: boolean
}

/**
 * Interface for client upsert payload (create or update)
 * Contains client information with an optional ID for updates
 *
 * @interface UpsertClientPayload
 * @property id - Optional UUID for updates (omit for creates)
 * @property user_id - UUID of the user who owns this client
 * @property name - First name of the client
 * @property last_name - Last name of the client (optional)
 * @property email - Contact email for the client
 * @property description - Optional notes about the client
 * @property phone - Client phone number (optional)
 * @property national_id - Client national ID (e.g., DNI, SSN, NIN) (optional)
 * @property date_of_birth - Client date of birth (optional)
 * @property address - Client address (optional)
 */
export interface UpsertClientPayload {
	id?: string
	user_id: string
	name: string
	last_name?: string | null
	email: string
	description?: string | null
	phone?: string | null
	national_id?: string | null
	date_of_birth?: string | null
	address?: string | null
	default_booking_mode?: 'online' | 'in_person' | null
}

/**
 * Interface for billing settings payload used in upsert operations
 * Simplified version that only includes the billing data
 *
 * @interface UpsertBillingPayload
 * @property billing_amount - Amount to charge per consultation
 * @property billing_type - Type of billing (defaults to 'in-advance')
 * @property currency - Currency code (defaults to 'EUR')
 */
export interface UpsertBillingPayload {
	billing_amount?: number | null
	billing_type?: BillingType
	currency?: string
	payment_email_lead_hours?: number | null
	vat_rate_percent?: number | null
}

/**
 * Creates a new client in the database
 * Only handles basic client information - no billing data
 *
 * @param payload - Client data to insert
 * @returns Promise<Client> - The created client object with generated ID
 * @throws Error if insertion fails or validation errors occur
 */
export async function createClient(
	payload: CreateClientPayload,
	supabaseClient?: SupabaseClient
): Promise<Client> {
	const client = supabaseClient || supabase
	const { data, error } = await client.from('clients').insert([payload]).select().single()

	if (error) throw error
	return data
}

/**
 * Creates client-specific billing settings in the billing_settings table
 * These settings will override any default user billing settings for this specific client
 *
 * The function sets:
 * - booking_id: null (client-specific, not booking-specific)
 * - is_default: false (not default settings, client-specific override)
 *
 * @param payload - Billing settings data for the client
 * @returns Promise<any> - The created billing settings object
 * @throws Error if insertion fails or unique constraints are violated
 */
export async function createClientBillingSettings(
	payload: ClientBillingSettingsPayload,
	supabaseClient?: SupabaseClient
) {
	const client = supabaseClient || supabase
	// Prepare the billing data with the correct structure for the billing_settings table
	const billingData: any = {
		user_id: payload.user_id,
		client_id: payload.client_id,
		booking_id: null, // Client-specific settings (not booking-specific)
		is_default: false, // Not default settings (client-specific override)
		billing_amount: payload.billing_amount,
		billing_type: payload.billing_type,
		currency: payload.currency || 'EUR', // Default to EUR if not specified
		payment_email_lead_hours: payload.payment_email_lead_hours ?? null,
		vat_rate_percent: payload.vat_rate_percent ?? null
	}
	if (payload.suppress_email !== undefined) {
		billingData.suppress_email = payload.suppress_email
	}

	const { data, error } = await client.from('billing_settings').insert([billingData]).select().single()

	if (error) throw error
	return data
}

/**
 * Combined function to create a client with optional billing settings
 * This is the main function used by the UI to create clients
 *
 * The process:
 * 1. Create the client first (always succeeds)
 * 2. If billing settings are provided, create those separately
 * 3. Return the created client
 *
 * This approach ensures that:
 * - Clients can be created without billing settings
 * - Billing settings are only created when explicitly requested
 * - If billing creation fails, the client still exists
 *
 * @param clientPayload - Basic client information
 * @param billingPayload - Optional billing settings (omits user_id and client_id as they're derived)
 * @returns Promise<Client> - The created client object
 * @throws Error if client creation fails or billing settings creation fails
 */
export async function createClientWithBilling(
	clientPayload: CreateClientPayload,
	billingPayload?: Omit<ClientBillingSettingsPayload, 'user_id' | 'client_id'>,
	supabaseClient?: SupabaseClient
): Promise<Client> {
	// Create the client first - this establishes the client record
	const client = await createClient(clientPayload, supabaseClient)

	// If billing settings are provided, create them
	if (billingPayload) {
		await createClientBillingSettings(
			{
				user_id: clientPayload.user_id,
				client_id: client.id, // Use the newly created client's ID
				...billingPayload
			},
			supabaseClient
		)
	}

	// Return the client - billing settings are created separately but linked
	return client
}

/**
 * Upserts (creates or updates) a client with optional billing settings
 * This is the unified function that can handle both creation and updates
 *
 * HOW IT WORKS:
 * - If payload.id is provided → Updates existing client using upsert
 * - If payload.id is omitted → Creates new client using insert
 * - Billing settings are always upserted separately using existing function
 *
 * ADVANTAGES:
 * - Single function for both create and edit operations
 * - Consistent behavior for billing settings
 * - Simpler UI logic (no need to know if creating or updating)
 * - Avoids PostgreSQL conflict constraint issues
 *
 * @param clientPayload - Client information with optional ID
 * @param billingPayload - Optional billing settings
 * @returns Promise<Client> - The created or updated client object
 * @throws Error if upsert fails or validation errors occur
 */
export async function upsertClientWithBilling(
	clientPayload: UpsertClientPayload,
	billingPayload?: UpsertBillingPayload,
	supabaseClient?: SupabaseClient
): Promise<Client> {
	const db = supabaseClient || supabase
	let clientData: Client

	// Check if this is an update (has ID) or create (no ID)
	if (clientPayload.id) {
		// UPDATE: Use upsert for existing client
		const { data, error } = await db
			.from('clients')
			.upsert(clientPayload, {
				onConflict: 'id',
				ignoreDuplicates: false
			})
			.select()
			.single()

		if (error) throw error
		clientData = data
	} else {
		// CREATE: Use insert for new client
		const { data, error } = await db.from('clients').insert([clientPayload]).select().single()

		if (error) throw error
		clientData = data
	}

	// If billing settings are provided, handle them appropriately
	if (billingPayload) {
		if (clientPayload.id) {
			// UPDATE: Manually handle existing client billing settings
			// First check if billing settings exist for this client
			const existingBillingSettings = await getClientBillingSettings(clientPayload.user_id, clientData.id, db)

			const billingData: any = {
				user_id: clientPayload.user_id,
				client_id: clientData.id,
				booking_id: null,
				is_default: false,
				billing_amount: billingPayload.billing_amount || null,
				billing_type: billingPayload.billing_type || 'in-advance',
				currency: billingPayload.currency || 'EUR',
				payment_email_lead_hours: billingPayload.payment_email_lead_hours ?? null,
				vat_rate_percent: billingPayload.vat_rate_percent ?? null
			}
			if ((billingPayload as any).suppress_email !== undefined) {
				billingData.suppress_email = (billingPayload as any).suppress_email
			}

			if (existingBillingSettings) {
				// Update existing billing settings
				const { error } = await db
					.from('billing_settings')
					.update(billingData)
					.eq('id', existingBillingSettings.id)

				if (error) throw error
			} else {
				// Create new billing settings
				const { error } = await db.from('billing_settings').insert([billingData])

				if (error) throw error
			}
		} else {
			// CREATE: Use the original create function for new client billing settings
			const createPayload: ClientBillingSettingsPayload = {
				user_id: clientPayload.user_id,
				client_id: clientData.id,
				billing_amount: billingPayload.billing_amount || null,
				billing_type: billingPayload.billing_type || 'in-advance',
				currency: billingPayload.currency || 'EUR',
				payment_email_lead_hours: billingPayload.payment_email_lead_hours ?? null,
				vat_rate_percent: billingPayload.vat_rate_percent ?? null
			}
			if ((billingPayload as any).suppress_email !== undefined) {
				createPayload.suppress_email = (billingPayload as any).suppress_email
			}
			await createClientBillingSettings(createPayload, db)
		}
	}

	// Return the client
	return clientData
}

/**
 * Checks if a client with the given email already exists for a user.
 * Case-insensitive match on email. Optionally exclude a specific client ID (for edit mode).
 *
 * @param userId - The user who owns the clients
 * @param email - The email to check
 * @param excludeClientId - Optional client ID to exclude from the search
 * @returns Promise<{ exists: boolean; existingClientId?: string | null }>
 */
export async function clientEmailExists(
	userId: string,
	email: string,
	excludeClientId?: string,
	supabaseClient?: SupabaseClient
): Promise<{ exists: boolean; existingClientId?: string | null }> {
	const db = supabaseClient || supabase
	const trimmedEmail = (email || '').trim()
	if (!trimmedEmail) {
		return { exists: false, existingClientId: null }
	}

	let query = db.from('clients').select('id').eq('user_id', userId).ilike('email', trimmedEmail).limit(1)

	if (excludeClientId) {
		query = query.neq('id', excludeClientId)
	}

	const { data, error } = await query
	if (error) throw error

	const exists = (data?.length ?? 0) > 0
	return {
		exists,
		existingClientId: exists ? (data?.[0]?.id ?? null) : null
	}
}

/**
 * Finds a client by email for a practitioner or creates one if it doesn't exist.
 * - Case-insensitive match on email
 * - Minimal required fields: user_id, name, email
 *
 * @param userId - Practitioner user id (owner of the client)
 * @param name - Patient first name (fallback to email local-part if empty)
 * @param email - Patient email (required)
 * @param supabaseClient - Optional Supabase client (service role for public endpoints)
 */
export async function findOrCreateClientByEmail(
	userId: string,
	name: string,
	email: string,
	supabaseClient?: SupabaseClient
): Promise<Client> {
	const client = supabaseClient || supabase
	const trimmedEmail = (email || '').trim()
	if (!trimmedEmail) throw new Error('Email is required')

	// Try to find existing client by email for this user (case-insensitive)
	// If multiple exist, pick the most recently created one
	const { data: existingList, error: existingErr } = await client
		.from('clients')
		.select('*')
		.eq('user_id', userId)
		.ilike('email', trimmedEmail)
		.order('created_at', { ascending: false })
		.limit(1)

	if (!existingErr && existingList && existingList.length > 0) {
		return existingList[0] as Client
	}

	// Create a new client with minimal fields
	const safeName = name && name.trim().length > 0 ? name.trim() : trimmedEmail.split('@')[0]
	const { data: created, error: insertError } = await client
		.from('clients')
		.insert([{ user_id: userId, name: safeName, email: trimmedEmail }])
		.select()
		.single()

	if (insertError) throw insertError
	return created as Client
}
