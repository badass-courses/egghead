'use server'

import { updateTranscriptForCaller } from '@/lib/transcript-query'
import { requireContentEditor } from '@/server/require-editor'

import { DeepgramResponse } from './transcript-deepgram-response'

/**
 * Updates a video transcript with new Deepgram response data. Delegates to the
 * checked writer in lib/transcript-query (runtime parse, videoResource row,
 * update on the parent post) so both editor copies share one policy.
 */
export async function updateTranscript(
	videoResourceId: string,
	deepgramResponse: DeepgramResponse,
) {
	await requireContentEditor()
	return updateTranscriptForCaller(videoResourceId, deepgramResponse)
}
