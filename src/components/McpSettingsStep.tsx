'use client'

import { useCallback, useEffect, useState } from 'react'
import type { OAuthGrant } from '@supabase/supabase-js'
import { Bot, Check, Copy, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react'
import { useUser } from '@/contexts/UserContext'
import { createClient } from '@/lib/supabase/client'
import {
	getRecentMcpAuditLogs,
	isMcpEnabledForUser,
	setMcpEnabledForUser,
	type McpAuditLogEntry
} from '@/lib/db/mcp-audit'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useToast } from '@/components/ui/use-toast'

export function McpSettingsStep() {
	const { user } = useUser()
	const { toast } = useToast()

	const [loading, setLoading] = useState(true)
	const [mcpEnabled, setMcpEnabled] = useState(true)
	const [savingToggle, setSavingToggle] = useState(false)
	const [copied, setCopied] = useState(false)
	const [grants, setGrants] = useState<OAuthGrant[]>([])
	const [grantsUnsupported, setGrantsUnsupported] = useState(false)
	const [revokingClientId, setRevokingClientId] = useState<string | null>(null)
	const [auditLogs, setAuditLogs] = useState<McpAuditLogEntry[]>([])
	const [mcpUrl, setMcpUrl] = useState('/api/mcp')

	useEffect(() => {
		if (typeof window !== 'undefined') {
			setMcpUrl(`${window.location.origin}/api/mcp`)
		}
	}, [])

	const loadData = useCallback(async () => {
		if (!user) return
		setLoading(true)
		const supabase = createClient()

		try {
			const [enabled, logs] = await Promise.all([
				isMcpEnabledForUser(user.id, supabase).catch(() => true),
				getRecentMcpAuditLogs(user.id, 20, supabase).catch(() => [])
			])
			setMcpEnabled(enabled)
			setAuditLogs(logs)

			try {
				const { data, error } = await supabase.auth.oauth.listGrants()
				if (error) {
					setGrantsUnsupported(true)
					setGrants([])
				} else {
					setGrantsUnsupported(false)
					setGrants(data || [])
				}
			} catch {
				setGrantsUnsupported(true)
				setGrants([])
			}
		} finally {
			setLoading(false)
		}
	}, [user])

	useEffect(() => {
		loadData()
	}, [loadData])

	const handleToggleMcp = async () => {
		if (!user) return
		const nextValue = !mcpEnabled
		setSavingToggle(true)
		try {
			const supabase = createClient()
			await setMcpEnabledForUser(user.id, nextValue, supabase)
			setMcpEnabled(nextValue)
			toast({
				title: nextValue ? 'Acceso IA activado' : 'Acceso IA desactivado',
				description: nextValue
					? 'Tus asistentes autorizados pueden volver a conectarse a Coco.'
					: 'Todas las peticiones de asistentes IA quedan bloqueadas de inmediato.'
			})
		} catch (error) {
			toast({
				variant: 'destructive',
				title: 'No se pudo guardar el cambio',
				description: error instanceof Error ? error.message : 'Error inesperado'
			})
		} finally {
			setSavingToggle(false)
		}
	}

	const handleCopyUrl = async () => {
		try {
			await navigator.clipboard.writeText(mcpUrl)
			setCopied(true)
			setTimeout(() => setCopied(false), 2000)
		} catch {
			toast({
				variant: 'destructive',
				title: 'No se pudo copiar la URL'
			})
		}
	}

	const handleRevokeGrant = async (clientId: string, clientName?: string) => {
		setRevokingClientId(clientId)
		try {
			const supabase = createClient()
			const { error } = await supabase.auth.oauth.revokeGrant({ clientId })
			if (error) {
				throw error
			}
			setGrants((prev) => prev.filter((g) => g.client.id !== clientId))
			toast({
				title: 'Conexión revocada',
				description: `${clientName || 'El asistente'} ya no tiene acceso a tu cuenta.`
			})
		} catch (error) {
			toast({
				variant: 'destructive',
				title: 'Error al revocar acceso',
				description: error instanceof Error ? error.message : 'Error inesperado'
			})
		} finally {
			setRevokingClientId(null)
		}
	}

	if (loading) {
		return (
			<div className="pt-8 flex items-center justify-center h-48">
				<Spinner size="sm" color="dark" />
			</div>
		)
	}

	return (
		<div className="pt-8 max-w-2xl space-y-6">
			<div>
				<h2 className="text-2xl font-bold text-gray-900">Asistentes IA (MCP)</h2>
				<p className="text-sm text-gray-600 mt-1">
					Conecta Coco con ChatGPT o Claude para consultar tu agenda, crear o cancelar citas y gestionar pagos
					mediante OAuth 2.1.
				</p>
			</div>

			{/* Master Kill Switch */}
			<div className="rounded-xl bg-white border border-gray-200 p-5 flex items-start justify-between gap-4">
				<div>
					<h3 className="text-base font-semibold text-gray-900">Permitir acceso a asistentes IA</h3>
					<p className="text-sm text-gray-600 mt-1">
						Si lo desactivas, cualquier asistente conectado recibirá un error 403 al intentar acceder a tus
						datos.
					</p>
				</div>
				<Button
					type="button"
					variant={mcpEnabled ? 'outline' : 'default'}
					disabled={savingToggle}
					onClick={handleToggleMcp}
					className="shrink-0"
				>
					{savingToggle ? <Spinner size="sm" /> : mcpEnabled ? 'Desactivar' : 'Activar'}
				</Button>
			</div>

			{/* MCP Endpoint URL & Setup */}
			<div className="rounded-xl bg-white border border-gray-200 p-5 space-y-4">
				<div className="flex items-center gap-2">
					<Bot className="h-5 w-5 text-teal-600" />
					<h3 className="text-base font-semibold text-gray-900">URL del servidor MCP</h3>
				</div>

				<div className="flex items-center gap-2">
					<code className="flex-1 rounded-lg bg-gray-50 border border-gray-200 px-3 py-2 text-sm text-gray-800 break-all">
						{mcpUrl}
					</code>
					<Button type="button" variant="outline" onClick={handleCopyUrl} className="shrink-0">
						{copied ? <Check className="h-4 w-4 text-teal-600" /> : <Copy className="h-4 w-4" />}
						<span className="ml-1.5">{copied ? 'Copiada' : 'Copiar'}</span>
					</Button>
				</div>

				<div className="text-xs text-gray-600 space-y-1.5">
					<p>
						<strong>ChatGPT:</strong> Ajustes → Aplicaciones / Conectores → Añadir conector MCP personalizado
						y pega esta URL.
					</p>
					<p>
						<strong>Claude (Web / Desktop):</strong> Ajustes → Conectores → Añadir conector personalizado y
						pega esta URL.
					</p>
				</div>
			</div>

			{/* Connected OAuth Applications */}
			<div className="rounded-xl bg-white border border-gray-200 p-5 space-y-4">
				<div className="flex items-center justify-between">
					<h3 className="text-base font-semibold text-gray-900">Aplicaciones conectadas</h3>
					<Button type="button" variant="ghost" size="sm" onClick={loadData}>
						<RefreshCw className="h-4 w-4" />
					</Button>
				</div>

				{grantsUnsupported ? (
					<div className="rounded-lg bg-amber-50 border border-amber-200 p-3 flex items-start gap-2.5 text-xs text-amber-900">
						<ShieldAlert className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
						<span>
							Activa <strong>OAuth Server</strong> (y Dynamic Client Registration) en Supabase Auth para
							gestionar aplicaciones conectadas desde aquí.
						</span>
					</div>
				) : grants.length === 0 ? (
					<p className="text-sm text-gray-500">Todavía no has autorizado ningún asistente IA.</p>
				) : (
					<ul className="divide-y divide-gray-100">
						{grants.map((grant) => (
							<li key={grant.client.id} className="py-3 flex items-center justify-between gap-4">
								<div>
									<p className="text-sm font-medium text-gray-900">
										{grant.client.name || grant.client.id}
									</p>
									<p className="text-xs text-gray-500">
										Autorizado el {new Date(grant.granted_at).toLocaleString('es-ES')}
									</p>
								</div>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={revokingClientId === grant.client.id}
									onClick={() => handleRevokeGrant(grant.client.id, grant.client.name)}
								>
									{revokingClientId === grant.client.id ? (
										<Spinner size="sm" />
									) : (
										<>
											<Trash2 className="h-3.5 w-3.5 mr-1.5 text-red-600" />
											Revocar
										</>
									)}
								</Button>
							</li>
						))}
					</ul>
				)}
			</div>

			{/* Recent MCP Activity Audit Log */}
			<div className="rounded-xl bg-white border border-gray-200 p-5 space-y-3">
				<h3 className="text-base font-semibold text-gray-900">Actividad reciente de asistentes</h3>
				{auditLogs.length === 0 ? (
					<p className="text-sm text-gray-500">Sin llamadas registradas todavía.</p>
				) : (
					<div className="divide-y divide-gray-100">
						{auditLogs.map((entry) => (
							<div key={entry.id} className="py-2.5 flex items-start justify-between gap-3 text-sm">
								<div className="min-w-0">
									<div className="flex items-center gap-2 flex-wrap">
										<code className="text-xs font-medium bg-gray-100 px-1.5 py-0.5 rounded text-gray-800">
											{entry.tool_name}
										</code>
										{entry.dry_run && (
											<span className="text-[11px] px-1.5 py-0.5 rounded bg-blue-50 text-blue-700">
												preview
											</span>
										)}
										<span
											className={`text-[11px] px-1.5 py-0.5 rounded ${
												entry.status === 'success'
													? 'bg-emerald-50 text-emerald-700'
													: entry.status === 'blocked'
														? 'bg-amber-50 text-amber-800'
														: 'bg-red-50 text-red-700'
											}`}
										>
											{entry.status}
										</span>
									</div>
									{entry.summary && (
										<p className="text-xs text-gray-600 mt-1 break-words">{entry.summary}</p>
									)}
								</div>
								<span className="text-xs text-gray-400 shrink-0">
									{new Date(entry.created_at).toLocaleString('es-ES')}
								</span>
							</div>
						))}
					</div>
				)}
			</div>
		</div>
	)
}
