import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { McpAuthContext } from '@/lib/mcp/auth'
import { registerCocoMcpTools, type McpToolsDeps } from '@/lib/mcp/tools'
import { MCP_CORS_HEADERS } from '@/lib/mcp/oauth-metadata'

/**
 * Instantiates a per-request stateless MCP server bound to the authenticated practitioner.
 */
export function createCocoMcpServer(ctx: McpAuthContext, deps?: McpToolsDeps): McpServer {
	const server = new McpServer({
		name: 'coco-scheduling',
		version: '1.0.0'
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
	const server = createCocoMcpServer(ctx, deps)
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
