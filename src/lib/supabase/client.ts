import { createBrowserClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'

export function createClient() {
	return createBrowserClient(
		process.env.NEXT_PUBLIC_SUPABASE_URL!,
		process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
	)
}

/**
 * Returns a lazy browser Supabase client that defers `createBrowserClient()`
 * until first property access. Prevents top-level imports of `src/lib/db/*`
 * from throwing in server/MCP/test environments when a server client is injected.
 */
export function createLazyClient(): SupabaseClient {
	let instance: SupabaseClient | null = null
	const getInstance = () => {
		if (!instance) {
			instance = createClient()
		}
		return instance
	}

	return new Proxy({} as SupabaseClient, {
		get(_target, prop) {
			const client = getInstance()
			const value = Reflect.get(client, prop, client)
			return typeof value === 'function' ? value.bind(client) : value
		}
	})
}
