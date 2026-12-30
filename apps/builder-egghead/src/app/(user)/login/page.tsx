import { headers } from 'next/headers'
import { Layout } from '@/components/app/layout'
import { Login } from '@/components/login'
import { staffLoginMode } from '@/server/staff-sign-in'

export const dynamic = 'force-dynamic'

export default async function LoginPage() {
	await headers()

	return (
		<Layout>
			<Login mode={staffLoginMode()} />
		</Layout>
	)
}
