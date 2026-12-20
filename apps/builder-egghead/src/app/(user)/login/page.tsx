import { headers } from 'next/headers'
import { Layout } from '@/components/app/layout'
import { Login } from '@/components/login'
import { loginProps } from '@/server/auth'

import { getCsrf } from './actions'

export const dynamic = 'force-dynamic'

export default async function LoginPage() {
	await headers()

	const props = loginProps()
	const csrfToken = props.mode === 'rails' ? await getCsrf() : ''

	return (
		<Layout>
			<Login csrfToken={csrfToken} {...props} />
		</Layout>
	)
}
