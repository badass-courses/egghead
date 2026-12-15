import * as React from 'react'
import { redirect } from 'next/navigation'
import { Layout } from '@/components/app/layout'
import { db } from '@/db'
import { deviceVerifications } from '@/db/schema'
import { describeDeviceCodeTiming } from '@/lib/device-code-timing'
import { isEditorRole } from '@/server/access-policy'
import { getServerAuthSession } from '@/server/auth'
import { eq } from 'drizzle-orm'

import Verify from './_components/verifiy'

export default async function Activate(props: {
	searchParams: Promise<{ user_code: string }>
}) {
	const searchParams = await props.searchParams
	const { session } = await getServerAuthSession()
	const userCode = searchParams.user_code
	const unAuthedCallbackUrl = `/activate%3Fuser_code=${userCode}`

	if (!session) {
		redirect(
			`/login?callbackUrl=${unAuthedCallbackUrl}&message=You must be logged in to activate your device.`,
		)
	}

	// Device tokens are for builder editors only.
	if (!isEditorRole((session.user?.roles ?? []).map((role) => role.name))) {
		redirect(
			'/activate/failure?message=Only builder editors can activate a device.',
		)
	}

	// Show when this code was requested, so an editor can tell a code their own
	// terminal just showed them from one someone else requested and sent them.
	// A code that can't be confirmed goes straight to the failure page.
	const grant = userCode
		? await db.query.deviceVerifications.findFirst({
				where: eq(deviceVerifications.userCode, userCode),
			})
		: undefined
	if (!grant) {
		redirect('/activate/failure?message=No verification found.')
	}
	if (grant.verifiedAt) {
		redirect('/activate/failure?message=Device already verified.')
	}
	const timing = describeDeviceCodeTiming(
		{ createdAt: grant.createdAt ?? null, expires: grant.expires },
		new Date(),
	)
	if (timing.state === 'expired') {
		redirect('/activate/failure?message=Code expired.')
	}

	return (
		<Layout>
			<Verify
				userCode={userCode}
				requested={timing.requested}
				expires={timing.expires}
			/>
		</Layout>
	)
}
