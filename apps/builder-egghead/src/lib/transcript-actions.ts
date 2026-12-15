'use server'

import { requireContentEditor } from '@/server/require-editor'

import type { DeepgramResponse } from './transcript-deepgram-response'
import { updateTranscriptForCaller } from './transcript-query'

/**
 * The transcript editor's only server action. updateTranscriptForCaller parses
 * both arguments and requires update on the video's parent post before any
 * write or event.
 */
export async function updateTranscript(
	videoResourceId: string,
	deepgramResponse: DeepgramResponse,
) {
	await requireContentEditor()
	return updateTranscriptForCaller(videoResourceId, deepgramResponse)
}
