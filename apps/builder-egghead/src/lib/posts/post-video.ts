import 'server-only'

import { db } from '@/db'
import { contentResource, contentResourceResource } from '@/db/schema'
import { and, eq, isNull } from 'drizzle-orm'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export function videoStatus(id: string, fields: Record<string, unknown> | null) {
	const state = typeof fields?.state === 'string' ? fields.state : 'unknown'
	const ready =
		state === 'ready' && typeof fields?.muxPlaybackId === 'string' && !!fields.muxPlaybackId.trim()
	return { id, state, ready }
}

export class LessonVideoRequired extends Error {}

/** The caller holds the post lock until both the video and the post are saved. */
export async function requireLessonVideo(
	tx: Transaction,
	postId: string,
	lessonPlaybackId: unknown,
) {
	const links = contentResourceResource
	const videos = await tx
		.select({ id: contentResource.id, fields: contentResource.fields })
		.from(links)
		.innerJoin(contentResource, eq(links.resourceId, contentResource.id))
		.where(
			and(
				eq(links.resourceOfId, postId),
				isNull(links.deletedAt),
				eq(contentResource.type, 'videoResource'),
				isNull(contentResource.deletedAt),
			),
		)
		.for('update')
	const video = videos[0]
	if (!video) throw new LessonVideoRequired('Attach a video before publishing this lesson.')
	if (videos.length !== 1)
		throw new LessonVideoRequired('Attach a single video before publishing this lesson.')
	if (lessonPlaybackId && lessonPlaybackId !== video.fields?.muxPlaybackId)
		throw new LessonVideoRequired('The lesson points to another video. Attach the video again.')
	const { state, ready } = videoStatus(video.id, video.fields)
	if (!ready) {
		const reason = state === 'ready' ? 'missing playback ID' : state
		throw new LessonVideoRequired(`The lesson video is not ready (${reason}).`)
	}
}

/** Keep the other resources and return the replaced ids for the editor's notifications. */
export async function replacePostVideo(tx: Transaction, postId: string, videoResourceId: string) {
	const current = await tx.query.contentResourceResource.findMany({
		where: eq(contentResourceResource.resourceOfId, postId),
		with: { resource: { columns: { type: true } } },
	})
	const removed = []
	for (const link of current) {
		if (link.resource?.type !== 'videoResource') continue
		await tx
			.delete(contentResourceResource)
			.where(
				and(
					eq(contentResourceResource.resourceOfId, postId),
					eq(contentResourceResource.resourceId, link.resourceId),
				),
			)
		removed.push(link.resourceId)
	}
	await tx
		.insert(contentResourceResource)
		.values({ resourceOfId: postId, resourceId: videoResourceId })
	return removed
}
