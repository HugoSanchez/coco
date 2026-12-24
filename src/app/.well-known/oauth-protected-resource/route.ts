import { NextResponse } from 'next/server'
import {
	createProtectedResourceMetadataResponse,
	MCP_CORS_HEADERS
} from '@/lib/mcp/oauth-metadata'

export const dynamic = 'force-dynamic'

/**
 * GET /.well-known/oauth-protected-resource
 * RFC 9728 Protected Resource Metadata for MCP OAuth 2.1 discovery (ChatGPT, Claude, etc.).
 */
export async function GET(request: Request) {
	return createProtectedResourceMetadataResponse(request)
}

export async function OPTIONS() {
	return new NextResponse(null, { status: 204, headers: MCP_CORS_HEADERS })
}
