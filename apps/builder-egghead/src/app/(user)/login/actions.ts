'use server'

import { redactEmailLog } from '@egghead/core/erasure-suppression'
import { headers } from 'next/headers'
import { env } from '@/env.mjs'
import { selfFetchHeaders } from '@/server/self-fetch'

export async function getCsrf() {
	const headerStore = await headers()
	const cookie = headerStore.get('cookie')
	const options: RequestInit = {
		headers: {
			...(cookie ? { cookie } : {}),
			...selfFetchHeaders(env.COURSEBUILDER_URL),
		},
		cache: 'no-cache',
	}

	return await fetch(`${env.COURSEBUILDER_URL}/api/auth/csrf`, options)
		.then(async (res) => {
			const resonseText = await res.text()
			const { csrfToken } = JSON.parse(resonseText)
			return csrfToken
		})
		.catch(async (e: unknown) => {
			console.log(
				await redactEmailLog(
					e,
					process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'],
				),
			)
			throw e
		})
}
