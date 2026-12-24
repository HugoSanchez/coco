'use client'

import { Suspense, useEffect } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useUser } from '@/contexts/UserContext'
import LoginForm from '@/components/LoginForm'
import { sanitizeRedirectPath } from '@/lib/auth/redirect'

function LoginContent() {
	const { user } = useUser()
	const router = useRouter()
	const searchParams = useSearchParams()
	const redirectTo = sanitizeRedirectPath(searchParams.get('redirectTo') || searchParams.get('next'))

	useEffect(() => {
		if (user) {
			router.replace(redirectTo || '/dashboard')
		}
	}, [user, router, redirectTo])

	if (user) return null

	return (
		<div className="w-full h-screen flex items-center justify-center">
			<LoginForm redirectTo={redirectTo} />
		</div>
	)
}

export default function Login() {
	return (
		<Suspense fallback={<div className="w-full h-screen flex items-center justify-center" />}>
			<LoginContent />
		</Suspense>
	)
}
