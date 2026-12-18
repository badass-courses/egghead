import { headers } from 'next/headers'
import { selfFetchHeaders } from '@/server/self-fetch'

export const dynamic = 'force-dynamic'

export async function GET() {
	const requestHeaders = await headers()
	// Vercel Cron sends `Authorization: Bearer $CRON_SECRET` once CRON_SECRET is
	// set on the project. Without it, refuse: this path is exempt from the proxy.
	const secret = process.env.CRON_SECRET
	if (!secret || requestHeaders.get('authorization') !== `Bearer ${secret}`) {
		return new Response(null, { status: 401 })
	}
	const res = await fetch(`${process.env.COURSEBUILDER_URL}/api/inngest`, {
		method: 'PUT',
		headers: selfFetchHeaders(`${process.env.COURSEBUILDER_URL}`),
	})
	// Status only. The Response carries set-cookie (the Auth.js CSRF cookie,
	// or a session cookie if one rode along), so never log it, its headers
	// or its body.
	const outcome = { status: res.status, ok: res.ok }
	if (res.ok) console.log('refreshing inngest', outcome)
	else console.warn('refreshing inngest failed', outcome)
	return new Response(null, {
		status: 200,
	})
}
