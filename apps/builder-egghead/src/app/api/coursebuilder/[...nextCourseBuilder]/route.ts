import { handlers } from '@/coursebuilder/course-builder-config'
import {
	isTranscriptionCallback,
	verifyTranscriptionCallbacks,
} from '@/coursebuilder/transcription-callback-guard'
import { env } from '@/env.mjs'
import type { NextRequest } from 'next/server'

/**
 * The one CourseBuilder route the builder uses: Deepgram brings a transcript
 * here. Matched on the whole path. The package's other routes are closed, for
 * editors too, and so is any it adds later.
 */
const TRANSCRIPT_CALLBACK = '/api/coursebuilder/webhook/deepgram'

const closed = () => new Response(null, { status: 404 })

// The callback must carry a valid signature, checked before CourseBuilder's
// handler runs (sec-20261214-049).
const transcriptCallback = verifyTranscriptionCallbacks(
	handlers.POST,
	() => env.NEXTAUTH_SECRET,
)

export const GET = closed

export async function POST(request: NextRequest) {
	if (new URL(request.url).pathname === TRANSCRIPT_CALLBACK)
		return transcriptCallback(request)
	// Nothing sends one here today. If something did, its transcript would go
	// missing. The address stays out of the log: it holds the signature.
	if (isTranscriptionCallback(request.url))
		console.error(
			JSON.stringify({
				event: 'transcription.callback.refused',
				reason: 'not the exact callback address',
			}),
		)
	return closed()
}
