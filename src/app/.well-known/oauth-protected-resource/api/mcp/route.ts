import { NextResponse } from 'next/server'
import {
	createProtectedResourceMetadataResponse,
	MCP_CORS_HEADERS
} from '@/lib/mcp/oauth-metadata'

export const dynamic = 'force-dynamic'

/**
 * GET /.well-known/oauth-protected-resource/api/mcp
 * Path-scoped RFC 9728 Protected Resource Metadata for MCP clients that append the resource path.
 */
export async function GET(request: Request) {
	return createProtectedResourceMetadataResponse(request)
}

export async function OPTIONS() {
	return new NextResponse(null, { status: 204, headers: MCP_CORS_HEADERS })
}
