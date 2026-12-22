import { NextResponse } from 'next/server'
import { authenticateMcpRequest } from '@/lib/mcp/auth'
import { handleMcpHttpRequest } from '@/lib/mcp/server'
import { MCP_CORS_HEADERS } from '@/lib/mcp/oauth-metadata'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * POST /api/mcp
 * Stateless Streamable HTTP Model Context Protocol (MCP) endpoint for
 * ChatGPT, Claude, and other OAuth 2.1 MCP clients.
 */
export async function POST(request: Request) {
	const auth = await authenticateMcpRequest(request)
	if (!auth.ok) {
		return auth.response
	}

	return handleMcpHttpRequest(request, auth.context)
}

export async function OPTIONS() {
	return new NextResponse(null, { status: 204, headers: MCP_CORS_HEADERS })
}

export async function GET() {
	return NextResponse.json(
		{ error: 'method_not_allowed', message: 'Stateless MCP server accepts POST requests only.' },
		{
			status: 405,
			headers: {
				...MCP_CORS_HEADERS,
				Allow: 'POST, OPTIONS'
			}
		}
	)
}

export async function DELETE() {
	return NextResponse.json(
		{ error: 'method_not_allowed', message: 'Stateless MCP server does not maintain sessions.' },
		{
			status: 405,
			headers: {
				...MCP_CORS_HEADERS,
				Allow: 'POST, OPTIONS'
			}
		}
	)
}
