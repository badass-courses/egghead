import 'server-only'

import { courseBuilderAdapter, db } from '@/db'
import { eggheadPgQuery } from '@/db/eggheadPostgres'
import {
	contentResource,
	contentResourceResource,
	contentResourceTag as contentResourceTagTable,
} from '@/db/schema'
import {
	generateContentHash,
	Post,
	PostAction,
	PostSchema,
	PostUpdate,
	updatePostSlug,
} from '@/lib/posts'
import { guid } from '@coursebuilder/utils/guid'
import slugify from '@sindresorhus/slugify'
import { eq } from 'drizzle-orm'
import readingTime from 'reading-time'

import { getMuxAsset } from '@coursebuilder/video-processing/mux'

import {
	clearLessonPublishedAt,
	clearPlaylistPublishedAt,
	createEggheadLessonVersion,
	determineEggheadAccess,
	determineEggheadLessonState,
	determineEggheadVisibilityState,
	setLessonPublishedAt,
	setPlaylistPublishedAt,
	updateEggheadLesson,
	updateEggheadPlaylist,
	writeLegacyTaggingsToEgghead,
} from '../egghead'
import { createNewPostVersion } from '../posts-version-query'
import { EggheadTag } from '../tags'
import { upsertPostToTypeSense } from '../typesense/post'
import { getPost } from './read'

/**
 * Unguarded post writers. Server-only, so none of them gets a Next action id.
 * Callers check the caller first: the guarded actions in ./write, the
 * device-token API routes (getUserAbilityForRequest plus a row check) and
 * Inngest (sec-20261214-041).
 */

/**
 * Updates all tags for a post in a transaction
 */
export async function updatePostTags(postId: string, tags: EggheadTag[]) {
	await db
		.transaction(async (trx) => {
			await trx
				.delete(contentResourceTagTable)
				.where(eq(contentResourceTagTable.contentResourceId, postId))

			await trx.insert(contentResourceTagTable).values(
				tags.map((tag) => ({
					contentResourceId: postId,
					tagId: tag.id,
				})),
			)
		})
		.then(() => writeLegacyTaggingsToEgghead(postId))
}

/**
 * Writes post updates to the database and syncs with external systems
 */
export async function writePostUpdateToDatabase(input: {
	currentPost?: Post
	postUpdate: PostUpdate
	action: PostAction
	updatedById: string
}) {
	const {
		currentPost = await getPost(input.postUpdate.id),
		postUpdate,
		action = 'save',
		updatedById,
	} = input

	if (!currentPost) {
		throw new Error(`Post with id ${input.postUpdate.id} not found.`)
	}

	if (!postUpdate.fields.title) {
		throw new Error('Title is required')
	}

	let postSlug = updatePostSlug(currentPost, postUpdate.fields.title)

	const postGuid = currentPost?.fields.slug.split('~')[1] || guid()

	if (postUpdate.fields.title !== currentPost.fields.title) {
		postSlug = `${slugify(postUpdate.fields.title ?? '')}~${postGuid}`
	}

	const lessonState = await determineEggheadLessonState(
		action,
		postUpdate.fields.state,
	)

	const lessonVisibilityState = await determineEggheadVisibilityState(
		postUpdate.fields.visibility,
		postUpdate.fields.state,
	)

	const isPublished = postUpdate.fields.state === 'published'

	const access = await determineEggheadAccess(postUpdate?.fields?.access)

	const duration = await getVideoDuration(currentPost.resources)
	const timeToRead = Math.floor(
		readingTime(currentPost.fields.body ?? '').time / 1000,
	)

	const videoResourceId =
		postUpdate.videoResourceId ??
		currentPost.resources?.find(
			(resource) => resource.resource.type === 'videoResource',
		)?.resourceId

	const videoResource = videoResourceId
		? await courseBuilderAdapter.getVideoResource(videoResourceId)
		: null

	if (currentPost.fields.eggheadLessonId) {
		await updateEggheadLesson({
			title: postUpdate.fields.title,
			slug: postSlug, // probably bypassing friendly id here, does it matter?
			guid: postGuid,
			body: postUpdate.fields.body ?? '',
			eggheadLessonId: currentPost.fields.eggheadLessonId,
			state: lessonState,
			visibilityState: lessonVisibilityState,
			access,
			duration: duration > 0 ? duration : timeToRead,
			...(videoResource?.muxPlaybackId && {
				hlsUrl: `https://stream.mux.com/${videoResource.muxPlaybackId}.m3u8`,
			}),
			published: isPublished,
		})

		if (action === 'publish') {
			await setLessonPublishedAt(
				currentPost.fields.eggheadLessonId,
				new Date().toISOString(),
			)
		}

		if (action === 'unpublish') {
			await clearLessonPublishedAt(currentPost.fields.eggheadLessonId)
		}
	} else if (currentPost.fields.eggheadPlaylistId) {
		await updateEggheadPlaylist({
			title: postUpdate.fields.title,
			slug: postSlug,
			guid: postGuid,
			body: postUpdate.fields.body ?? '',
			eggheadPlaylistId: currentPost.fields.eggheadPlaylistId,
			state: lessonState,
			visibilityState: lessonVisibilityState,
			accessState: access ? 'pro' : 'free',
		})

		if (action === 'publish') {
			await setPlaylistPublishedAt(
				currentPost.fields.eggheadPlaylistId,
				new Date().toISOString(),
			)
		}

		if (action === 'unpublish') {
			await clearPlaylistPublishedAt(currentPost.fields.eggheadPlaylistId)
		}
	}

	await courseBuilderAdapter.updateContentResourceFields({
		id: currentPost.id,
		fields: {
			...currentPost.fields,
			...postUpdate.fields,
			slug: postSlug,
		},
	})

	const updatedPost = await getPost(currentPost.id)

	if (!updatedPost) {
		throw new Error(`Post with id ${currentPost.id} not found.`)
	}

	const newContentHash = generateContentHash(updatedPost)

	const currentContentHash = currentPost.currentVersionId?.split('~')[1]

	if (newContentHash !== currentContentHash) {
		await createNewPostVersion(updatedPost, updatedById)
		if (updatedPost.fields.eggheadLessonId) {
			await createEggheadLessonVersion(
				updatedPost.fields.eggheadLessonId,
				'Post metadata updated',
			)
		}
	}

	try {
		await upsertPostToTypeSense(updatedPost, action)
	} catch (error) {
		console.error('Error in upsertPostToTypeSense', error)
	}

	return updatedPost
}

/**
 * Permanently deletes a post from the database
 * Changes egghead lesson state to 'retired'
 */
export async function deletePostFromDatabase(id: string) {
	const post = PostSchema.nullish().parse(await getPost(id))

	if (!post) {
		throw new Error(`Post with id ${id} not found.`)
	}

	if (post.fields.eggheadLessonId) {
		await eggheadPgQuery(`UPDATE lessons SET state = 'retired' WHERE id = $1`, [
			post.fields.eggheadLessonId,
		])
	}

	await db
		.delete(contentResourceResource)
		.where(eq(contentResourceResource.resourceOfId, id))

	await db.delete(contentResource).where(eq(contentResource.id, id))

	return true
}

/**
 * Gets the duration of a video for a post
 */
export async function getVideoDuration(
	resources: Post['resources'],
): Promise<number> {
	const videoResource = resources?.find(
		(resource) => resource.resource.type === 'videoResource',
	)
	if (videoResource) {
		const muxAsset = await getMuxAsset(videoResource.resource.fields.muxAssetId)
		return muxAsset?.duration ? Math.floor(muxAsset.duration) : 0
	}
	return 0
}
