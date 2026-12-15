import 'server-only'

import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Signed Deepgram callback URLs (sec-20261214-049), byte-identical to
 * `@coursebuilder/core` 3.3's `signTranscriptionCallback` and
 * `verifyTranscriptionCallback` (course-builder #1227 and #1228): HMAC-SHA256
 * hex over `coursebuilder:transcription-callback:v2:<video id>:<expiry>`,
 * 24 h TTL, 5 min skew on the upper bound, params `videoResourceId`, `exp`,
 * `sig` in that order. When the builder moves to core 3.3, delete this module
 * and set `callbackSecret` on the providers; existing URLs keep verifying. The
 * test vectors in transcription-callback-signature.test.ts come from core
 * 3.3.1's own signer.
 */

export const TRANSCRIPTION_CALLBACK_TTL_SECONDS = 24 * 60 * 60
export const TRANSCRIPTION_CALLBACK_SKEW_SECONDS = 5 * 60
const CALLBACK_SIGNATURE_LABEL = 'coursebuilder:transcription-callback:v2:'

const nowInSeconds = () => Math.floor(Date.now() / 1000)

/**
 * The hex signature for one video id and expiry (unix seconds).
 * @throws When the secret is missing or empty: never sign with no secret.
 */
export function signTranscriptionCallback(
	secret: string | undefined,
	videoResourceId: string,
	expiresAt: number,
) {
	if (!secret) {
		throw new Error('Transcription callback secret is not configured')
	}
	return createHmac('sha256', secret)
		.update(`${CALLBACK_SIGNATURE_LABEL}${videoResourceId}:${expiresAt}`)
		.digest('hex')
}

/**
 * Constant-time check of a callback's `sig` and `exp` for a video id. Refuses a
 * missing secret, a missing or malformed signature or expiry, an expired one,
 * and one further out than the TTL plus skew.
 */
export function verifyTranscriptionCallback(
	secret: string | undefined,
	videoResourceId: string,
	signature: string | null | undefined,
	expiresAt: string | null | undefined,
	nowSeconds = nowInSeconds(),
) {
	if (!secret || !videoResourceId) return false
	if (!signature || !expiresAt || !/^\d{1,12}$/.test(expiresAt)) return false
	const exp = Number(expiresAt)
	if (
		exp < nowSeconds ||
		exp >
			nowSeconds +
				TRANSCRIPTION_CALLBACK_TTL_SECONDS +
				TRANSCRIPTION_CALLBACK_SKEW_SECONDS
	) {
		return false
	}
	const expected = Buffer.from(
		signTranscriptionCallback(secret, videoResourceId, exp),
		'utf8',
	)
	const supplied = Buffer.from(signature, 'utf8')
	return (
		expected.length === supplied.length && timingSafeEqual(expected, supplied)
	)
}

/**
 * A `getCallbackUrl` for the Deepgram provider that adds `exp` and `sig` the
 * way core 3.3 does.
 * @throws When the secret is missing, so no unsigned callback URL is issued.
 * @example
 * `DeepgramProvider({ ..., getCallbackUrl: signedTranscriptionCallbackUrl(() => env.NEXTAUTH_SECRET) })`
 */
export function signedTranscriptionCallbackUrl(
	getSecret: () => string | undefined,
	now: () => number = nowInSeconds,
) {
	return ({
		baseUrl,
		params,
	}: {
		baseUrl: string
		params: Record<string, string>
	}) => {
		const videoResourceId = params.videoResourceId
		if (!videoResourceId) {
			throw new Error('Transcription callback needs a videoResourceId')
		}
		const expiresAt = now() + TRANSCRIPTION_CALLBACK_TTL_SECONDS
		const search = new URLSearchParams({
			...params,
			exp: String(expiresAt),
			sig: signTranscriptionCallback(getSecret(), videoResourceId, expiresAt),
		})
		return `${baseUrl}?${search.toString()}`
	}
}
