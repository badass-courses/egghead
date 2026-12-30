import 'server-only'

import { isDeepStrictEqual } from 'node:util'
import { db } from '@/db'
import { contentResource, contentResourceResource } from '@/db/schema'
import { eq } from 'drizzle-orm'

export class TranscriptionUnavailable extends Error {
	constructor(readonly reason: 'video_unavailable' | 'transcript_unavailable') {
		super(reason)
	}
}

/** Use the same lock order as a correction through set_transcript. */
export async function saveTranscription(
	videoId: string,
	deepgramResults: unknown,
	rendered: { transcript: string; srt: string; wordLevelSrt: string },
) {
	const rawId = 'raw-transcript-' + videoId
	await db.transaction(async (tx) => {
		const lock = async (id: string) => {
			const [row] = await tx.select().from(contentResource).where(eq(contentResource.id, id)).for('update')
			return row
		}
		const video = await lock(videoId)
		if (!video || video.id !== videoId || video.type !== 'videoResource' ||
			video.deletedAt || video.fields?.state === 'deleted') throw new TranscriptionUnavailable('video_unavailable')

		const raw = await lock(rawId)
		if (!raw) {
			await tx.insert(contentResource).values({
				id: rawId, type: 'raw-transcript', createdById: video.createdById,
				fields: { deepgramResults },
			})
			await tx.insert(contentResourceResource).values({ resourceOfId: videoId, resourceId: rawId })
		} else {
			if (raw.id !== rawId || raw.type !== 'raw-transcript' || raw.deletedAt)
				throw new TranscriptionUnavailable('transcript_unavailable')
			if (!isDeepStrictEqual(raw.fields?.deepgramResults, deepgramResults))
				await tx.update(contentResource)
					.set({ fields: { ...raw.fields, deepgramResults } })
					.where(eq(contentResource.id, rawId))
		}

		const fields = { ...video.fields, ...rendered }
		if (!isDeepStrictEqual(video.fields, fields))
			await tx.update(contentResource).set({ fields }).where(eq(contentResource.id, videoId))
	})
}
