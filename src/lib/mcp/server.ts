import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { McpAuthContext } from '@/lib/mcp/auth'
import { registerCocoMcpTools, type McpToolsDeps } from '@/lib/mcp/tools'
import { MCP_CORS_HEADERS, resolveRequestOrigin } from '@/lib/mcp/oauth-metadata'

export interface CreateCocoMcpServerOptions {
	origin?: string
}

/**
 * Instantiates a per-request stateless MCP server bound to the authenticated practitioner,
 * including standard MCP branding metadata (title, description, websiteUrl, icons).
 */
export function createCocoMcpServer(
	ctx: McpAuthContext,
	deps?: McpToolsDeps,
	options?: CreateCocoMcpServerOptions
): McpServer {
	const baseOrigin = (options?.origin || process.env.NEXT_PUBLIC_BASE_URL || 'https://www.itscoco.app').replace(
		/\/+$/,
		''
	)

	const server = new McpServer({
		name: 'coco-scheduling',
		title: 'Coco',
		version: '1.0.0',
		description: 'Agenda, pacientes y facturación para profesionales de la salud',
		websiteUrl: 'https://www.itscoco.app',
		icons: [
			{
				src: `${baseOrigin}/coco-logo-small.png`,
				mimeType: 'image/png',
				sizes: ['264x265']
			}
		]
	})

	registerCocoMcpTools(server, ctx, deps)
	return server
}

/**
 * Handles a single stateless Streamable HTTP MCP request and appends CORS headers.
 */
export async function handleMcpHttpRequest(
	request: Request,
	ctx: McpAuthContext,
	deps?: McpToolsDeps
): Promise<Response> {
	const origin = resolveRequestOrigin(request)
	const server = createCocoMcpServer(ctx, deps, { origin })
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true
	})

	try {
		await server.connect(transport)
		const rawResponse = await transport.handleRequest(request)
		const headers = new Headers(rawResponse.headers)
		for (const [key, value] of Object.entries(MCP_CORS_HEADERS)) {
			headers.set(key, value)
		}
		return new Response(rawResponse.body, {
			status: rawResponse.status,
			statusText: rawResponse.statusText,
			headers
		})
	} finally {
		await Promise.allSettled([transport.close(), server.close()])
	}
}
