import 'server-only'

import { db } from '@/db'
import { contentResourceResource } from '@/db/schema'
import {
	VIDEO_ATTACHED_EVENT,
	VIDEO_DETACHED_EVENT,
} from '@/inngest/events/video-attachment'
import { inngest } from '@/inngest/inngest.server'
import { refreshWeb } from '@/lib/posts/refresh-web'
import { requireCanUpdateContent } from '@/server/require-content-update'
import { requireAttachableVideo } from '@/server/video-parent-access'
import { and, eq } from 'drizzle-orm'
import { replacePostVideo } from './posts/post-video'

/**
 * Video attach and detach for posts. Server-only, so neither becomes a Next
 * server action; the tRPC videoResource router is the entry point. Each checks
 * that the caller may update the post before it writes (sec-20261214-041).
 */

/**
 * Attaches a video resource to a post, replacing any existing video resource
 * @param postId - The ID of the post
 * @param videoResourceId - The ID of the video resource to attach
 * @returns True if successful, false otherwise
 */
export async function attachVideoResourceToPost(
	postId: string,
	videoResourceId: string,
) {
	// Outside the try: a refusal must reach the caller, not become `false`.
	const { ability } = await requireCanUpdateContent(postId)
	// The video must be the caller's to attach too (sec-20261214-041).
	await requireAttachableVideo(ability, videoResourceId)

	try {
		// The commit can succeed even if its reply is lost.
		const removed = await db
			.transaction((tx) => replacePostVideo(tx, postId, videoResourceId))
			.finally(() => refreshWeb([postId]))
		for (const id of removed) {
			try {
				await inngest.send({
					name: VIDEO_DETACHED_EVENT,
					data: { postId, videoResourceId: id },
				})
			} catch {
				console.error('post.video.detach.inngest.failed', { postId, videoResourceId: id })
			}
		}

		console.log('post.video.attached', {
			postId,
			videoResourceId,
		})

		// Send Inngest event for video attachment
		try {
			await inngest.send({
				name: VIDEO_ATTACHED_EVENT,
				data: {
					postId,
					videoResourceId,
				},
			})
		} catch (error) {
			console.error('post.video.attach.inngest.failed', {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
				postId,
				videoResourceId,
			})
		}

		return true
	} catch (error) {
		console.error('post.video.attach.failed', {
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
			postId,
			videoResourceId,
		})
		return false
	}
}

/**
 * Detaches a video resource from a post
 * @param postId - The ID of the post
 * @param videoResourceId - The ID of the video resource to detach
 * @returns True if successful, false otherwise
 */
export async function detachVideoResourceFromPost(
	postId: string,
	videoResourceId: string,
) {
	await requireCanUpdateContent(postId)

	try {
		await db
			.delete(contentResourceResource)
			.where(
				and(
					eq(contentResourceResource.resourceOfId, postId),
					eq(contentResourceResource.resourceId, videoResourceId),
				),
			)

		refreshWeb([postId])

		console.log('post.video.detached', {
			postId,
			videoResourceId,
		})

		// Send Inngest event for video detachment
		try {
			await inngest.send({
				name: VIDEO_DETACHED_EVENT,
				data: {
					postId,
					videoResourceId,
				},
			})
		} catch (error) {
			console.error('post.video.detach.inngest.failed', {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
				postId,
				videoResourceId,
			})
		}

		return true
	} catch (error) {
		console.error('post.video.detach.failed', {
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
			postId,
			videoResourceId,
		})
		return false
	}
}
