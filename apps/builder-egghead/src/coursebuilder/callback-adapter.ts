import type { NextCourseBuilderConfig } from '@coursebuilder/next'
import { z } from 'zod'
import { saveTranscription, TranscriptionUnavailable } from './save-transcription'

type Adapter = NonNullable<NextCourseBuilderConfig['adapter']>

const rendered = z.object({
	transcript: z.string(),
	srt: z.string(),
	wordLevelSrt: z.string(),
})

/**
 * Core only hands us timed words when the raw transcript is missing.
 * Report it missing for this request and stage the words and link in memory.
 * Save everything when core supplies the captions, before it sends ready events.
 */
export function callbackAdapter(adapter: Adapter, videoId: string): Adapter {
	const rawId = 'raw-transcript-' + videoId
	let words: unknown
	let linked = false
	return {
		...adapter,
		async getContentResource(id) {
			if (id === rawId) return null
			if (id !== videoId) throw new Error('Unexpected video')
			return adapter.getContentResource(id)
		},
		async createContentResource(row) {
			if (row.id !== rawId || row.type !== 'raw-transcript') throw new Error('Unexpected transcript')
			words = row.fields.deepgramResults
			return {
				...row,
				resources: [],
				createdAt: null,
				updatedAt: null,
				deletedAt: null,
				organizationId: null,
				createdByOrganizationMembershipId: null,
			}
		},
		async addResourceToResource({ parentResourceId, childResourceId }) {
			if (parentResourceId !== videoId || childResourceId !== rawId)
				throw new Error('Unexpected transcript link')
			linked = true
			return null
		},
		async updateContentResourceFields({ id, fields }) {
			if (id !== videoId || !linked || !words) throw new Error('Incomplete transcription')
			try {
				await saveTranscription(id, words, rendered.parse(fields))
			} catch (error) {
				const reason = error instanceof TranscriptionUnavailable ? error.reason : 'save_failed'
				console.error(JSON.stringify({ event: 'transcription.callback.failed', reason }))
				throw new Error('Transcription save failed')
			}
			return null
		},
	}
}
