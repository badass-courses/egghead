import 'server-only'

import { NextResponse, type NextRequest } from 'next/server'

import { verifyTranscriptionCallback } from './transcription-callback-signature'

/**
 * Transcription callbacks write a video's transcript, SRT and word-level SRT
 * for whatever `videoResourceId` the URL names, on a path that is public so
 * Deepgram can reach it (sec-20261214-049). This runs before CourseBuilder's
 * POST handler and refuses, with 401, any transcription callback without a
 * valid signature, or every one when no secret is configured. Every other
 * request passes through untouched.
 */

const BASE_PATH = '/api/coursebuilder'
const TRANSCRIPTION_PROVIDER_IDS = new Set(['deepgram'])

/**
 * True for a request core would route to a transcription provider's webhook
 * (`<base>/webhook/<provider id>`), parsed the way core parses it.
 */
export function isTranscriptionCallback(url: string) {
	const { pathname } = new URL(url)
	if (!pathname.startsWith(BASE_PATH)) return false
	const [action, providerId] = pathname
		.slice(BASE_PATH.length)
		.replace(/^\/+/, '')
		.split('/')
	return (
		action === 'webhook' &&
		typeof providerId === 'string' &&
		TRANSCRIPTION_PROVIDER_IDS.has(providerId.toLowerCase())
	)
}

type Handler<T> = (req: NextRequest, arg?: T) => Promise<Response> | Response

const refuse = (reason: 'no_secret' | 'bad_signature') => {
	console.error(
		JSON.stringify({ event: 'transcription.callback.refused', reason }),
	)
	return NextResponse.json('invalid transcription callback', { status: 401 })
}

/**
 * Wraps the CourseBuilder POST handler with the signed-callback check.
 * @example
 * `export const POST = verifyTranscriptionCallbacks(cbPost, () => env.NEXTAUTH_SECRET)`
 */
export function verifyTranscriptionCallbacks<T>(
	handler: Handler<T>,
	getCallbackSecret: () => string | undefined,
): Handler<T> {
	return async (req, arg) => {
		if (!isTranscriptionCallback(req.url)) return handler(req, arg)

		const secret = getCallbackSecret()
		// NEXTAUTH_SECRET isn't set.
		if (!secret) return refuse('no_secret')
		const { searchParams } = new URL(req.url)
		// Core reads the first videoResourceId too, so both check the same id.
		const videoResourceId = searchParams.get('videoResourceId') ?? ''
		if (
			!verifyTranscriptionCallback(
				secret,
				videoResourceId,
				searchParams.get('sig'),
				searchParams.get('exp'),
			)
		) {
			// Missing, wrong or expired.
			return refuse('bad_signature')
		}
		return handler(req, arg)
	}
}
