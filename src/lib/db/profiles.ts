/**
 * User Profile Database Operations
 *
 * This module handles all database operations related to user profiles, including:
 * - Profile creation and updates
 * - Username validation and uniqueness checking
 * - Profile picture uploads and management
 * - Retrieving user profiles with associated schedules
 *
 * PROFILE STRUCTURE:
 * - Basic profile data is stored in the 'profiles' table
 * - Profile pictures are stored in Supabase Storage ('profile-pictures' bucket)
 * - Schedules are linked to profiles via user_id foreign key
 *
 * SECURITY:
 * - All operations are protected by Row Level Security (RLS)
 * - Users can only access and modify their own profiles
 * - Public profile data can be accessed via username for booking pages
 */

import { createLazyClient as createSupabaseClient } from '@/lib/supabase/client'
import type { SupabaseClient } from '@supabase/supabase-js'
const supabase = createSupabaseClient()

/**
 * Extended user profile interface that includes associated schedule data
 * Used for public booking pages where both profile and schedule info are needed
 *
 * @interface UserProfileWithSchedule
 * @property id - UUID of the user
 * @property name - Display name of the user
 * @property description - User's bio/description
 * @property profile_picture_url - URL to the user's profile picture
 * @property schedules - Associated schedule configuration
 */
export interface UserProfileWithSchedule {
	id: string
	name: string
	last_name?: string | null
	full_name?: string | null
	description: string
	profile_picture_url?: string
	schedules?: {
		id: string
		user_id: string
		meeting_duration: number
		timezone: string
		weekly_schedule: any // Weekly availability configuration (JSON)
		created_at: string
		updated_at: string
	}
	pricing?: {
		amount: number
		currency: string
		first_consultation_amount?: number | null
	}
}

/**
 * Basic user profile interface matching the profiles table structure
 * Used for profile management and updates
 *
 * @interface Profile
 * @property id - UUID of the user (matches auth.users.id)
 * @property name - Display name (can be null for new users)
 * @property username - Unique username for public booking URLs
 * @property email - User's email address
 * @property description - User's bio/description
 * @property profile_picture_url - URL to profile picture in storage
 */
export interface Profile {
	id: string
	name: string | null
	last_name?: string | null
	full_name?: string | null
	username: string | null
	email: string
	description: string | null
	profile_picture_url: string | null
	// Default address for in-person appointments
	default_in_person_location_text?: string | null
	default_booking_mode?: 'online' | 'in_person'
	// Fiscal identity (issuer) fields for invoicing
	tax_id?: string | null
	fiscal_address_line1?: string | null
	fiscal_address_line2?: string | null
	fiscal_city?: string | null
	fiscal_province?: string | null
	fiscal_postal_code?: string | null
	fiscal_country?: string | null
}

/**
 * Returns a user's full name using name + last_name when available.
 */
export function getUserFullName(user: { name: string | null; last_name?: string | null } | null): string {
	if (!user) return 'Usuario'
	const first = (user.name || '').trim()
	const last = (user.last_name || '').trim()
	return (first + ' ' + last).trim() || first || last || 'Usuario'
}

/**
 * Retrieves a user's profile by their username (case-insensitive) with public fields.
 */
export async function getProfileByUsername(username: string, supabaseClient?: SupabaseClient): Promise<Profile | null> {
	const client = supabaseClient || supabase
	const { data, error } = await client
		.from('profiles')
		.select(
			'id, name, last_name, full_name, username, email, description, profile_picture_url, default_in_person_location_text, tax_id, updated_at'
		)
		.ilike('username', username)
		.single()

	if (error) {
		if ((error as any).code === 'PGRST116') return null
		throw error
	}
	return data as any
}

/**
 * Retrieves a user's complete profile and schedule data by username
 *
 * This function is primarily used for public booking pages where visitors
 * need to see the user's profile information and available time slots.
 *
 * The function performs two separate queries to avoid complex JOINs and
 * ensure we get exactly the data we need:
 * 1. Fetch profile data by username
 * 2. Fetch associated schedule data by user_id
 *
 * @param username - The unique username to search for
 * @returns Promise<UserProfileWithSchedule> - Combined profile and schedule data
 * @throws Error if profile not found, schedule not found, or database error
 */
export async function getUserProfileAndScheduleByUsername(username: string, supabaseClient?: SupabaseClient) {
	const client = supabaseClient || supabase
	// First query: Get the basic profile data using the unique username
	const { data: profile, error: profileError } = await client
		.from('profiles')
		.select('*')
		.eq('username', username)
		.single() // We expect exactly one result due to unique constraint

	if (profileError) throw profileError

	// Second query: Get the associated schedule using the profile's user_id
	const { data: schedule, error: scheduleError } = await client
		.from('schedules')
		.select('*')
		.eq('user_id', profile.id)
		.single() // Each user should have exactly one schedule

	if (scheduleError) throw scheduleError

	// Combine the data into a single object for easier consumption
	return {
		...profile,
		schedule
	} as UserProfileWithSchedule
}

/**
 * Validates if a username is available for use
 *
 * Usernames must be unique across the platform as they're used in public URLs.
 * This function checks for conflicts while allowing users to keep their current username.
 *
 * @param username - The username to validate
 * @param currentUsername - The user's current username (optional, for updates)
 * @returns Promise<boolean> - true if username is available, false if taken
 */
export async function validateUsername(
	username: string,
	currentUsername?: string | null,
	supabaseClient?: SupabaseClient
) {
	// If the username is the same as current, it's always valid (no change)
	if (username === currentUsername) return true

	const client = supabaseClient || supabase
	// Check if any other user has this username
	const { data, error } = await client.from('profiles').select('username').eq('username', username).single()

	// PGRST116 error code means "no rows found" - username is available
	if (error?.code === 'PGRST116') {
		return true
	}

	// If we found a matching username, it's not available
	// If there was any other error, assume it's not available for safety
	return false
}

/**
 * Updates a user's profile information
 *
 * Uses upsert to handle both profile creation and updates seamlessly.
 * This is particularly useful for new users who may not have a profile row yet.
 *
 * @param userId - UUID of the user whose profile to update
 * @param profileData - Partial profile data to update (only changed fields)
 * @throws Error if update fails or user doesn't have permission
 */
export async function updateProfile(
	userId: string,
	profileData: Partial<Profile>,
	supabaseClient?: SupabaseClient
) {
	const client = supabaseClient || supabase
	const { error } = await client
		.from('profiles')
		.upsert([{ id: userId, ...(profileData as any) }], { onConflict: 'id' })
	if (error) throw error
}

/** Updates an existing profile without attempting to insert missing required fields. */
export async function updateDefaultBookingMode(
	userId: string,
	mode: 'online' | 'in_person',
	supabaseClient?: SupabaseClient
) {
	const client = supabaseClient || supabase
	const { error } = await client
		.from('profiles')
		.update({ default_booking_mode: mode })
		.eq('id', userId)
		.select('id')
		.single()
	if (error) throw error
}

/**
 * Updates fiscal identity fields for a user profile (issuer data for invoices).
 */
export async function updateFiscalData(
	userId: string,
	data: {
		tax_id: string
		fiscal_address_line1: string
		fiscal_address_line2?: string | null
		fiscal_city: string
		fiscal_province: string
		fiscal_postal_code: string
		fiscal_country?: string
	},
	supabaseClient?: SupabaseClient
): Promise<void> {
	const client = supabaseClient || supabase
	const { error } = await client
		.from('profiles')
		.update({
			tax_id: data.tax_id,
			fiscal_address_line1: data.fiscal_address_line1,
			fiscal_address_line2: data.fiscal_address_line2 ?? null,
			fiscal_city: data.fiscal_city,
			fiscal_province: data.fiscal_province,
			fiscal_postal_code: data.fiscal_postal_code,
			fiscal_country: data.fiscal_country || 'ES'
		})
		.eq('id', userId)
	if (error) throw error
}

/**
 * Uploads a profile picture to Supabase Storage and returns the public URL
 *
 * The function:
 * 1. Generates a unique filename to prevent conflicts
 * 2. Uploads the file to the 'profile-pictures' storage bucket
 * 3. Returns the public URL for immediate use
 *
 * Note: This function only handles the file upload. You should call updateProfile()
 * separately to save the URL to the user's profile record.
 *
 * @param userId - UUID of the user uploading the picture
 * @param file - The image file to upload
 * @returns Promise<string> - Public URL of the uploaded image
 * @throws Error if upload fails or file is invalid
 */
export async function uploadProfilePicture(userId: string, file: File) {
	// Extract file extension for proper file typing
	const fileExt = file.name.split('.').pop()

	// Create unique filename to prevent conflicts and enable versioning
	const fileName = `${userId}-${Date.now()}.${fileExt}`

	// Upload file to the 'profile-pictures' storage bucket
	const { error: uploadError } = await supabase.storage.from('profile-pictures').upload(fileName, file)

	console.log('uploadError', uploadError)
	if (uploadError) throw uploadError

	// Get the public URL for the uploaded file
	const {
		data: { publicUrl }
	} = supabase.storage.from('profile-pictures').getPublicUrl(fileName)

	return publicUrl
}

/**
 * Resolves a user's ID by their username.
 * Accepts an optional Supabase client (use a service-role client for server/public APIs).
 *
 * @param username - The public username
 * @param supabaseClient - Optional Supabase client to use
 * @returns Promise<string | null> - The user ID or null if not found
 */
export async function getUserIdByUsername(username: string, supabaseClient?: SupabaseClient): Promise<string | null> {
	const client = supabaseClient || supabase
	const { data, error } = await client.from('profiles').select('id').eq('username', username).single()

	if (error) {
		if ((error as any).code === 'PGRST116') return null
		throw error
	}
	return (data as any)?.id ?? null
}

/**
 * Retrieves a user's profile by their user ID
 *
 * @param userId - UUID of the user whose profile to fetch
 * @returns Promise<Profile | null> - User profile or null if not found
 * @throws Error if database operation fails
 */
export async function getProfileById(userId: string, supabaseClient?: SupabaseClient): Promise<Profile | null> {
	// Use provided client or fall back to default
	const client = supabaseClient || supabase

	const { data: profile, error } = await client.from('profiles').select('*').eq('id', userId).single()

	if (error) {
		if (error.code === 'PGRST116') return null // Not found
		throw error
	}
	return profile
}

/**
 * Retrieves multiple profiles by their user IDs in a single query.
 * Useful to avoid N+1 queries when many bookings need practitioner data.
 *
 * @param userIds - Array of user UUIDs
 * @param supabaseClient - Optional Supabase client instance
 * @returns Promise<Array<Profile>> - Matching profile rows (may be fewer than userIds)
 */
export async function getProfilesByIds(userIds: string[], supabaseClient?: SupabaseClient): Promise<Profile[]> {
	if (!userIds || userIds.length === 0) return []

	// Use provided client or fall back to default
	const client = supabaseClient || supabase

	const { data, error } = await client.from('profiles').select('*').in('id', userIds)

	if (error) throw error
	return (data as any) || []
}

/**
 * Retrieves a user's email by their user ID
 * Convenience function for cases where only email is needed
 *
 * @param userId - UUID of the user whose email to fetch
 * @param supabaseClient - Optional Supabase client instance (uses default if not provided)
 * @returns Promise<string | null> - User email or null if not found
 * @throws Error if database operation fails
 */
export async function getUserEmail(userId: string, supabaseClient?: SupabaseClient): Promise<string | null> {
	// Use provided client or fall back to default
	const client = supabaseClient || supabase

	const { data: profile, error } = await client.from('profiles').select('email').eq('id', userId).single()

	if (error) {
		if (error.code === 'PGRST116') return null // Not found
		throw error
	}
	return profile.email
}

// Retrieves a user's profile by email (helper for OAuth callbacks)
export async function getProfileByEmail(email: string, supabaseClient?: SupabaseClient) {
	const client = supabaseClient || supabase
	const { data, error } = await client.from('profiles').select('*').eq('email', email).single()
	return { data, error }
}

// TODO: Add additional profile-related functions as needed:
// - deleteProfile()
// - searchProfiles()
// - updateLastActive()
// - getProfileStats()
