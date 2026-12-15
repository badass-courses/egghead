import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Signed caption URLs for Mux. Mux fetches a video's SRT from the builder
 * when we add a text track, with no credentials, so the URL itself is the
 * authorization: HMAC-SHA256 hex over
 * `egghead-builder:mux-captions:v1:<video id>:<expiry>`, keyed with the
 * builder's auth secret, the same shape as the transcription callback
 * signature. The label differs, so a transcription callback signature can
 * never pass as a caption signature or the other way round.
 *
 * Mux may fetch a while after the track is created, so a URL lives an hour.
 */

export const MUX_CAPTIONS_PATH = '/api/mux/captions'
export const MUX_CAPTIONS_TTL_SECONDS = 60 * 60
export const MUX_CAPTIONS_SKEW_SECONDS = 5 * 60
const LABEL = 'egghead-builder:mux-captions:v1:'

const nowInSeconds = () => Math.floor(Date.now() / 1000)

/**
 * The hex signature for one video id and expiry (unix seconds).
 * @throws When the secret is missing or empty: never sign with no secret.
 */
export function signMuxCaptions(
	secret: string | undefined,
	videoResourceId: string,
	expiresAt: number,
) {
	if (!secret) throw new Error('Mux captions secret is not configured')
	return createHmac('sha256', secret)
		.update(`${LABEL}${videoResourceId}:${expiresAt}`)
		.digest('hex')
}

/**
 * Constant-time check of a caption URL's `sig` and `exp` for a video id.
 * Refuses a missing secret or id, a missing or malformed signature or expiry,
 * an expired one, and one further out than the TTL plus skew.
 */
export function verifyMuxCaptions(
	secret: string | undefined,
	videoResourceId: string | null | undefined,
	signature: string | null | undefined,
	expiresAt: string | null | undefined,
	nowSeconds = nowInSeconds(),
) {
	if (!secret || !videoResourceId) return false
	if (!signature || !expiresAt || !/^\d{1,12}$/.test(expiresAt)) return false
	const exp = Number(expiresAt)
	if (
		exp < nowSeconds ||
		exp > nowSeconds + MUX_CAPTIONS_TTL_SECONDS + MUX_CAPTIONS_SKEW_SECONDS
	) {
		return false
	}
	const expected = Buffer.from(
		signMuxCaptions(secret, videoResourceId, exp),
		'utf8',
	)
	const supplied = Buffer.from(signature, 'utf8')
	return (
		expected.length === supplied.length && timingSafeEqual(expected, supplied)
	)
}

/**
 * The URL Mux fetches a video's captions from: `videoResourceId`, `exp`,
 * `sig`, in that order.
 * @throws When the secret is missing, so no unsigned URL is ever issued.
 */
export function signedMuxCaptionsUrl(
	siteRootUrl: string,
	secret: string | undefined,
	videoResourceId: string,
	nowSeconds = nowInSeconds(),
) {
	const expiresAt = nowSeconds + MUX_CAPTIONS_TTL_SECONDS
	const url = new URL(MUX_CAPTIONS_PATH, siteRootUrl)
	url.search = new URLSearchParams({
		videoResourceId,
		exp: String(expiresAt),
		sig: signMuxCaptions(secret, videoResourceId, expiresAt),
	}).toString()
	return url.toString()
}
