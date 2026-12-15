import 'server-only'

import { revalidateTag } from 'next/cache'
import { courseBuilderAdapter, db } from '@/db'
import { contentResource, contentResourceResource } from '@/db/schema'
import { inngest } from '@/inngest/inngest.server'
import { getServerAuthSession } from '@/server/auth'
import { subject } from '@casl/ability'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'

import { VIDEO_SRT_READY_EVENT } from '@coursebuilder/core/events/video'
import { VIDEO_TRANSCRIPT_READY_EVENT } from '@coursebuilder/core/events/video'
import {
	srtFromTranscriptResult,
	transcriptAsParagraphsWithTimestamps,
	wordLevelSrtFromTranscriptResult,
} from '@coursebuilder/core/providers/deepgram'

import { DeepgramResponseSchema } from './transcript-deepgram-response'

/**
 * Server-only. The transcript editor's action lives in ./transcript-actions,
 * so getTranscript and the writer get no Next action id.
 */

export async function getTranscript(videoResourceId?: string | null) {
	if (!videoResourceId) {
		return null
	}
	const query = sql`
    SELECT
      JSON_EXTRACT (${contentResource.fields}, "$.transcript") AS transcript
    FROM
      ${contentResource}
    WHERE
      type = 'videoResource'
      AND id = ${videoResourceId};
 `
	return db
		.execute(query)
		.then((result) => {
			return (result.rows[0] as { transcript: string | null })?.transcript
		})
		.catch((error) => {
			return error
		})
}

/**
 * Refuses unless the signed-in caller can update a post this video belongs to.
 * The editor reaches a transcript from its post's edit page, which checks
 * manage on the post, so the check sits on the parent post rather than on the
 * video row (video rows are created by the upload pipeline). sec-20261214-041.
 */
async function requireVideoTranscriptEditor(videoResourceId: string) {
	const { session, ability } = await getServerAuthSession()
	if (!session?.user) {
		throw new Error('Unauthorized')
	}

	const video = await db.query.contentResource.findFirst({
		where: and(
			eq(contentResource.id, videoResourceId),
			eq(contentResource.type, 'videoResource'),
		),
	})
	if (!video) {
		throw new Error(`Video resource ${videoResourceId} not found.`)
	}

	const edges = await db.query.contentResourceResource.findMany({
		where: eq(contentResourceResource.resourceId, video.id),
	})
	const parentIds = edges.map((edge) => edge.resourceOfId)
	const parents = parentIds.length
		? await db.query.contentResource.findMany({
				where: inArray(contentResource.id, parentIds),
			})
		: []

	const canEdit = parents.some((parent) =>
		ability.can('update', subject('Content', { ...parent, resources: null })),
	)
	if (!canEdit) {
		throw new Error('Unauthorized')
	}

	return video.id
}

/**
 * Writes an edited transcript. Every check runs before any write or event:
 * runtime parse of both arguments, the stored row is a videoResource, and the
 * caller can update its parent post.
 */
export async function updateTranscriptForCaller(
	rawVideoResourceId: unknown,
	rawDeepgramResponse: unknown,
) {
	const parsedId = z.string().min(1).safeParse(rawVideoResourceId)
	const parsedResponse = DeepgramResponseSchema.safeParse(rawDeepgramResponse)
	if (!parsedId.success || !parsedResponse.success) {
		throw new Error('Invalid transcript update')
	}

	const videoResourceId = await requireVideoTranscriptEditor(parsedId.data)
	const { deepgramResults } = parsedResponse.data
	const srt = srtFromTranscriptResult(deepgramResults)
	const wordLevelSrt = wordLevelSrtFromTranscriptResult(deepgramResults)
	const transcript = transcriptAsParagraphsWithTimestamps(deepgramResults)

	await courseBuilderAdapter.updateContentResourceFields({
		id: `raw-transcript-${videoResourceId}`,
		fields: {
			deepgramResults,
		},
	})

	await courseBuilderAdapter.updateContentResourceFields({
		id: videoResourceId,
		fields: {
			transcript,
			srt,
			wordLevelSrt,
		},
	})

	await inngest.send({
		name: VIDEO_TRANSCRIPT_READY_EVENT,
		data: {
			videoResourceId,
		},
	})

	if (srt && wordLevelSrt && videoResourceId) {
		await inngest.send({
			name: VIDEO_SRT_READY_EVENT,
			data: {
				videoResourceId: videoResourceId,
			},
		})
	}

	revalidateTag('posts', 'max')
}
