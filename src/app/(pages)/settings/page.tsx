'use client'

import { useState, useEffect, Suspense } from 'react'
import { useUser } from '@/contexts/UserContext'
import { useSearchParams, useRouter } from 'next/navigation'
import { User, Calendar, CreditCard, Settings, Bot } from 'lucide-react'
import FiscalDataForm from '@/components/FiscalDataForm'
import { ProfileSetup } from '@/components/ProfileSetup'
import { CalendarStep } from '@/components/CalendarStep'
import { BillingPreferencesStep } from '@/components/BillingPreferencesStep'
import { PaymentsStep } from '@/components/PaymentsStep'
import { McpSettingsStep } from '@/components/McpSettingsStep'
import { Spinner } from '@/components/ui/spinner'
import { WeeklyAvailability } from '@/components/WeeklyAvailabilty2'
import { WeeklyAgenda } from '@/components/WeeklyAgenda'

type SettingsSection = 'profile' | 'calendar' | 'availability' | 'billing' | 'payments' | 'fiscal' | 'ai'

const settingsMenuItems = [
	{
		id: 'profile' as SettingsSection,
		label: 'Perfil',
		icon: User,
		description: 'Edita tus datos personales'
	},
	{
		id: 'calendar' as SettingsSection,
		label: 'Calendario',
		icon: Calendar,
		description: 'Configure your calendar settings'
	},
	{
		id: 'availability' as SettingsSection,
		label: 'Disponibilidad',
		icon: Calendar,
		description: 'Gestiona tu disponibilidad semanal'
	},
	{
		id: 'billing' as SettingsSection,
		label: 'Facturación',
		icon: CreditCard,
		description: 'Set up your default billing preferences'
	},
	{
		id: 'fiscal' as SettingsSection,
		label: 'Datos fiscales',
		icon: Settings,
		description: 'Información para emitir facturas'
	},
	{
		id: 'payments' as SettingsSection,
		label: 'Pasarela de Pago',
		icon: Settings,
		description: 'Configure your Stripe payment gateway'
	},
	{
		id: 'ai' as SettingsSection,
		label: 'Asistentes IA',
		icon: Bot,
		description: 'Conecta ChatGPT o Claude mediante MCP'
	}
]

function SettingsContent() {
	const { user, stripeOnboardingCompleted, calendarConnected } = useUser()
	const searchParams = useSearchParams()
	const router = useRouter()
	const [activeSection, setActiveSection] = useState<SettingsSection | null>(null) // Start with null to show loading
	const [isInitialized, setIsInitialized] = useState(false)

	// Minimal guard: send brand-new users to onboarding
	useEffect(() => {
		if (!user) return
		if (stripeOnboardingCompleted === null || calendarConnected === null) return
		if (stripeOnboardingCompleted === false && calendarConnected === false) {
			router.replace('/onboarding')
		}
	}, [user, stripeOnboardingCompleted, calendarConnected, router])

	// Set active section from URL parameter and handle calendar connection feedback
	useEffect(() => {
		// Check for tab parameter in URL and set active section
		const tabParam = searchParams.get('tab')
		if (tabParam && ['profile', 'calendar', 'availability', 'billing', 'payments', 'fiscal', 'ai'].includes(tabParam)) {
			setActiveSection(tabParam as SettingsSection)
			setIsInitialized(true)
		} else if (!tabParam) {
			// If no tab parameter, default to profile and update URL
			setActiveSection('profile')
			setIsInitialized(true)
			router.replace('/settings?tab=profile', { scroll: false })
		}

		// Handle calendar connection feedback from OAuth redirect
		const calendarConnected = searchParams.get('calendar_connected')
		if (calendarConnected === 'true') {
			console.log('Calendar successfully connected from settings')
			// Optional: Show success toast here
			// Clean up URL by removing the calendar_connected parameter
			setTimeout(() => {
				const currentTab = searchParams.get('tab') || 'calendar'
				router.replace(`/settings?tab=${currentTab}`, { scroll: false })
			}, 100)
		} else if (calendarConnected === 'false') {
			console.log('Calendar connection failed from settings')
			// Optional: Show error toast here
			// Clean up URL by removing the calendar_connected parameter
			setTimeout(() => {
				const currentTab = searchParams.get('tab') || 'calendar'
				router.replace(`/settings?tab=${currentTab}`, { scroll: false })
			}, 100)
		}
	}, [searchParams, router])

	/**
	 * Handles tab navigation - updates both state and URL
	 * This ensures the URL always reflects the current tab
	 */
	const handleTabChange = (newSection: SettingsSection) => {
		setActiveSection(newSection)
		// Update URL to reflect current tab
		router.push(`/settings?tab=${newSection}`, { scroll: false })
	}

	const renderSectionContent = () => {
		if (!activeSection) return null // Don't render content while loading

		switch (activeSection) {
			case 'profile':
				return (
					<div>
						<ProfileSetup
							title="Edita tu perfil"
							subtitle="Recuerda que esta información será visible para tus pacientes."
							buttonText="Guardar"
							loadingText="Guardando..."
							showSuccessToast={true}
							skipOnComplete={true}
							onComplete={() => {
								// This won't be called due to skipOnComplete=true
								console.log('Profile updated successfully')
							}}
						/>
					</div>
				)

			case 'calendar':
				return (
					<div className="">
						<CalendarStep
							title="Configuración de calendario"
							subtitle="Mantén a coco sincronizado con Google Calendar para gestionar tus citas automáticamente."
							buttonText="Guardar"
							loadingText="Guardando..."
							showContinueButton={false}
							source="settings"
							onComplete={() => {
								console.log('Calendar settings updated')
							}}
						/>
					</div>
				)

			case 'availability':
				return (
					<div className="">
						<div className="mt-0">
							<WeeklyAvailability />
						</div>
					</div>
				)

			case 'billing':
				return (
					<div className="">
						<BillingPreferencesStep
							showDefaultBookingMode
							title="Opciones de facturación"
							subtitle="Configura tus preferencias de facturación por defecto para tus consultas."
							buttonText="Guardar configuración"
							loadingText="Guardando..."
							showSuccessToast={true}
							skipOnComplete={true}
							onComplete={() => {
								// This won't be called due to skipOnComplete=true
								console.log('Billing preferences updated')
							}}
						/>
					</div>
				)

			case 'payments':
				return (
					<div className="">
						<PaymentsStep
							title="Pasarela de Pago"
							subtitle="Conecta tu cuenta de Stripe para recibir pagos de tus pacientes directamente a tu cuenta bancaria."
							buttonText="Configurar Stripe"
							loadingText="Configurando..."
							source="settings"
							onComplete={() => {
								console.log('Stripe payment gateway configured')
							}}
						/>
					</div>
				)

			case 'fiscal':
				return (
					<div className="">
						<FiscalDataForm onSaved={() => {}} />
					</div>
				)

			case 'ai':
				return (
					<div className="">
						<McpSettingsStep />
					</div>
				)

			default:
				return null
		}
	}

	// Show loading state until we know which tab to display
	if (!isInitialized) {
		return (
			<div className="min-h-screen bg-gray-50 pt-16">
				<div className="flex items-center justify-center h-64">
					<Spinner size="sm" color="dark" />
				</div>
			</div>
		)
	}

	return (
		<div className="min-h-screen bg-gray-50 pt-16">
			{/* Mobile tabs header */}
			<div className="md:hidden px-6 py-4">
				{window.innerWidth < 768 ? <h1 className="text-xl font-medium text-gray-900 mb-3">Settings</h1> : null}
				<div className="flex gap-2 overflow-x-auto scrollbar-hide py-4">
					{settingsMenuItems.map((item) => {
						const isActive = activeSection === item.id
						return (
							<button
								key={item.id}
								className={`flex-shrink-0 px-4 py-2 text-sm rounded-full border transition-colors ${
									isActive
										? 'bg-gray-900 text-white border-gray-900'
										: 'bg-white text-gray-700 border-gray-300'
								}`}
								onClick={() => handleTabChange(item.id)}
							>
								{item.label}
							</button>
						)
					})}
				</div>
			</div>

			<div className="flex">
				{/* Left Sidebar Menu (hidden on mobile) */}
				<div className="hidden md:block w-96 min-h-screen bg-gray-50 border-r border-gray-200">
					<div className="pt-8 px-16">
						<div className="mb-8">
							<h1 className="text-xl font-medium text-gray-900 mb-1">Settings</h1>
						</div>

						<nav className="space-y-1">
							{settingsMenuItems.map((item) => {
								const isActive = activeSection === item.id

								return (
									<button
										key={item.id}
										className={`w-full text-left px-3 py-2 text-base font-light rounded-md transition-colors ${
											isActive
												? 'bg-gray-200 font-medium text-gray-900'
												: 'text-gray-600 hover:text-gray-900 hover:bg-gray-50'
										}`}
										onClick={() => handleTabChange(item.id)}
									>
										{item.label}
									</button>
								)
							})}
						</nav>
					</div>
				</div>

				{/* Main Content Area */}
				<div className="flex-1">
					<div className="px-6 md:px-16 pb-14">{renderSectionContent()}</div>
				</div>
			</div>
		</div>
	)
}

export default function SettingsPage() {
	return (
		<Suspense
			fallback={
				<div className="min-h-screen bg-gray-50 pt-16">
					<div className="flex items-center justify-center h-64">
						<Spinner size="sm" color="dark" />
					</div>
				</div>
			}
		>
			<SettingsContent />
		</Suspense>
	)
}
