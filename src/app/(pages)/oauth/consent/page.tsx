'use client'

import { Suspense, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import type { OAuthAuthorizationDetails } from '@supabase/supabase-js'
import { ShieldCheck, Calendar, CreditCard, Users, AlertTriangle } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { setMcpEnabledForUser } from '@/lib/db/mcp-audit'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'

function OAuthConsentContent() {
	const searchParams = useSearchParams()
	const router = useRouter()
	const authorizationId = searchParams.get('authorization_id')

	const [loading, setLoading] = useState(true)
	const [submitting, setSubmitting] = useState<'approve' | 'deny' | null>(null)
	const [details, setDetails] = useState<OAuthAuthorizationDetails | null>(null)
	const [userId, setUserId] = useState<string | null>(null)
	const [userEmail, setUserEmail] = useState<string | null>(null)
	const [errorMsg, setErrorMsg] = useState<string | null>(null)

	useEffect(() => {
		let cancelled = false

		async function init() {
			try {
				if (!authorizationId) {
					setErrorMsg('Falta el parámetro authorization_id en la solicitud de autorización.')
					setLoading(false)
					return
				}

				const supabase = createClient()
				const {
					data: { user }
				} = await supabase.auth.getUser()

				if (!user) {
					const currentUrl = `${window.location.pathname}${window.location.search}`
					window.location.replace(`/login?redirectTo=${encodeURIComponent(currentUrl)}`)
					return
				}

				if (cancelled) return
				setUserId(user.id)
				setUserEmail(user.email || null)

				const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId)
				if (cancelled) return

				if (error || !data) {
					setErrorMsg(error?.message || 'No se pudo cargar la solicitud de autorización.')
					setLoading(false)
					return
				}

				if ('authorization_id' in data) {
					setDetails(data)
					setLoading(false)
				} else if (data.redirect_url) {
					// User already approved this client/scopes previously
					window.location.href = data.redirect_url
				} else {
					setErrorMsg('Respuesta de autorización inesperada.')
					setLoading(false)
				}
			} catch (err) {
				if (cancelled) return
				setErrorMsg(err instanceof Error ? err.message : 'Error inesperado al cargar la autorización.')
				setLoading(false)
			}
		}

		init()
		return () => {
			cancelled = true
		}
	}, [authorizationId, router])

	const handleApprove = async () => {
		if (!authorizationId) return
		setSubmitting('approve')
		setErrorMsg(null)

		try {
			const supabase = createClient()
			// Ensure MCP access is enabled when practitioner explicitly authorizes an assistant
			if (userId) {
				try {
					await setMcpEnabledForUser(userId, true, supabase)
				} catch {
					// Ignore if migration hasn't added column yet
				}
			}

			const { data, error } = await supabase.auth.oauth.approveAuthorization(authorizationId, {
				skipBrowserRedirect: true
			})

			if (error) {
				setErrorMsg(error.message)
				setSubmitting(null)
				return
			}

			if (data?.redirect_url) {
				window.location.href = data.redirect_url
			}
		} catch (err) {
			setErrorMsg(err instanceof Error ? err.message : 'Error al autorizar la conexión.')
			setSubmitting(null)
		}
	}

	const handleDeny = async () => {
		if (!authorizationId) return
		setSubmitting('deny')
		setErrorMsg(null)

		try {
			const supabase = createClient()
			const { data, error } = await supabase.auth.oauth.denyAuthorization(authorizationId, {
				skipBrowserRedirect: true
			})

			if (error) {
				setErrorMsg(error.message)
				setSubmitting(null)
				return
			}

			if (data?.redirect_url) {
				window.location.href = data.redirect_url
			} else {
				router.replace('/dashboard')
			}
		} catch (err) {
			setErrorMsg(err instanceof Error ? err.message : 'Error al cancelar la autorización.')
			setSubmitting(null)
		}
	}

	if (loading) {
		return (
			<div className="min-h-screen bg-gray-50 flex flex-col items-center justify-center gap-3 p-6">
				<Spinner size="md" color="dark" />
				<p className="text-sm text-gray-600">Cargando solicitud de conexión...</p>
			</div>
		)
	}

	const clientName = details?.client?.name || 'Asistente IA externo'
	const clientUri = details?.client?.uri || null
	const scopes = details?.scope
		? details.scope
				.split(' ')
				.map((s) => s.trim())
				.filter(Boolean)
		: []

	return (
		<div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
			<div className="w-full max-w-lg rounded-2xl bg-white border border-gray-200 shadow-sm p-6 md:p-8 space-y-6">
				<div className="flex items-start gap-3">
					<div className="h-11 w-11 rounded-xl bg-teal-50 text-teal-600 flex items-center justify-center shrink-0">
						<ShieldCheck className="h-6 w-6" />
					</div>
					<div>
						<h1 className="text-xl font-bold text-gray-900">Conectar con Coco</h1>
						<p className="text-sm text-gray-600 mt-1">
							<span className="font-semibold text-gray-900">{clientName}</span> solicita acceso a tu
							cuenta de Coco
							{userEmail ? (
								<>
									{' '}
									(<span className="font-medium text-gray-800">{userEmail}</span>)
								</>
							) : null}
							.
						</p>
						{clientUri && <p className="text-xs text-gray-400 mt-0.5 break-all">{clientUri}</p>}
					</div>
				</div>

				{errorMsg ? (
					<div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
						{errorMsg}
					</div>
				) : (
					<>
						<div className="rounded-xl bg-gray-50 border border-gray-200 p-4 space-y-3">
							<p className="text-xs font-semibold uppercase tracking-wide text-gray-500">
								Qué podrá hacer este asistente
							</p>
							<ul className="space-y-2.5 text-sm text-gray-700">
								<li className="flex items-start gap-2.5">
									<Calendar className="h-4 w-4 text-teal-600 mt-0.5 shrink-0" />
									<span>Consultar disponibilidad, ver, crear, reprogramar y cancelar citas.</span>
								</li>
								<li className="flex items-start gap-2.5">
									<Users className="h-4 w-4 text-teal-600 mt-0.5 shrink-0" />
									<span>Consultar tu lista de pacientes para agendar o gestionar cobros.</span>
								</li>
								<li className="flex items-start gap-2.5">
									<CreditCard className="h-4 w-4 text-teal-600 mt-0.5 shrink-0" />
									<span>
										Consultar pagos y estadísticas, marcar citas como pagadas o impagadas (con
										factura rectificativa) y tramitar reembolsos.
									</span>
								</li>
							</ul>
							{scopes.length > 0 && (
								<div className="pt-2 border-t border-gray-200 flex flex-wrap gap-1.5">
									{scopes.map((scope) => (
										<span
											key={scope}
											className="inline-flex items-center rounded-md bg-white border border-gray-200 px-2 py-0.5 text-xs text-gray-600"
										>
											{scope}
										</span>
									))}
								</div>
							)}
						</div>

						<div className="rounded-xl border border-amber-200 bg-amber-50 p-4 flex items-start gap-3">
							<AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
							<p className="text-xs text-amber-900 leading-relaxed">
								Al autorizar esta conexión, los datos de citas y pacientes que consultes desde{' '}
								<strong>{clientName}</strong> se enviarán a ese proveedor de IA. Por defecto, Coco
								oculta DNI y dirección salvo que los solicites explícitamente. Puedes revocar el acceso
								en cualquier momento desde <strong>Ajustes → Asistentes IA</strong>.
							</p>
						</div>

						<div className="flex gap-3 pt-1">
							<Button
								type="button"
								variant="outline"
								onClick={handleDeny}
								disabled={submitting !== null}
								className="flex-1 h-11"
							>
								{submitting === 'deny' ? <Spinner size="sm" /> : 'Cancelar'}
							</Button>
							<Button
								type="button"
								onClick={handleApprove}
								disabled={submitting !== null}
								className="flex-1 h-11"
							>
								{submitting === 'approve' ? <Spinner size="sm" /> : 'Autorizar acceso'}
							</Button>
						</div>
					</>
				)}
			</div>
		</div>
	)
}

export default function OAuthConsentPage() {
	return (
		<Suspense
			fallback={
				<div className="min-h-screen bg-gray-50 flex items-center justify-center">
					<Spinner size="md" color="dark" />
				</div>
			}
		>
			<OAuthConsentContent />
		</Suspense>
	)
}
