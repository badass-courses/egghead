import { headers } from 'next/headers'
import { selfFetchHeaders } from '@/server/self-fetch'
import {
	isLiveDeployment,
	isLiveJobHost,
	JOB_SYNC_HEADER,
	jobAddress,
	jobSyncKey,
} from '@egghead/core/job-registration'

export const dynamic = 'force-dynamic'
// Longer than a request below may take, so a slow answer still gets its alarm.
export const maxDuration = 120

const REQUEST_TIMEOUT_MS = 90_000

/**
 * Registers the background jobs of both apps with Inngest, every 5 minutes, so
 * a deploy's new or changed jobs are known within that time. Only on live:
 * anywhere else the builder registers itself at its configured address, without
 * our key, and never at a live one.
 */
export async function GET() {
	const requestHeaders = await headers()
	// Vercel Cron sends `Authorization: Bearer $CRON_SECRET` once CRON_SECRET is
	// set on the project. Without it, refuse: this path is exempt from the proxy.
	const secret = process.env.CRON_SECRET
	if (!secret || requestHeaders.get('authorization') !== `Bearer ${secret}`) {
		return new Response(null, { status: 401 })
	}
	if (!isLiveDeployment()) {
		const url = `${process.env.COURSEBUILDER_URL}/api/inngest`
		if (isLiveJobHost(url)) {
			console.error(
				'[jobs] Not live, so nothing was registered at the live address alert=job-sync-failed-builder',
			)
		} else await registerBuilder(url)
		return new Response(null, { status: 200 })
	}
	const key = jobSyncKey()
	// Registering goes on without it: if it's needed, the refusal is the next alarm.
	if (!key) {
		console.error(
			'[jobs] EGGHEAD_JOB_SYNC_SECRET is missing or not 64 hex characters alert=job-sync-key-missing',
		)
	}
	// `register` never throws, so neither app waits for or depends on the other.
	await Promise.all([registerBuilder(jobAddress('builder'), key), registerWebsite(key)])
	return new Response(null, { status: 200 })
}

async function registerBuilder(url: string, key?: string) {
	// Vercel's bypass value is for the builder's own addresses only.
	const outcome = await register(url, key, selfFetchHeaders(url))
	if (outcome.registered) console.log('[jobs] Registered the builder', outcome)
	else {
		console.error(
			"[jobs] Could not register the builder's background jobs alert=job-sync-failed-builder",
			outcome,
		)
	}
}

async function registerWebsite(key?: string) {
	const outcome = await register(jobAddress('web'), key)
	if (outcome.registered) console.log('[jobs] Registered the website', outcome)
	else {
		console.error(
			"[jobs] Could not register the website's background jobs alert=job-sync-failed-website",
			outcome,
		)
	}
}

/**
 * Status and yes or no, nothing else. The Response carries set-cookie (the
 * Auth.js CSRF cookie, or a session cookie if one rode along), and an error can
 * quote a header, so never log either of them or the body.
 */
async function register(
	url: string,
	key: string | undefined,
	ownHeaders: Record<string, string> = {},
) {
	let status: number | null = null
	try {
		const res = await fetch(url, {
			method: 'PUT',
			headers: { ...ownHeaders, ...(key ? { [JOB_SYNC_HEADER]: key } : {}) },
			// Our key must not follow a redirect to another address.
			redirect: 'manual',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		})
		status = res.status
		const answer: unknown = JSON.parse(await res.text())
		const registered =
			status === 200 &&
			typeof answer === 'object' &&
			answer !== null &&
			'message' in answer &&
			answer.message === 'Successfully registered'
		return { status, registered }
	} catch {
		// No answer in time, or one that isn't the SDK's.
		return { status, registered: false }
	}
}
