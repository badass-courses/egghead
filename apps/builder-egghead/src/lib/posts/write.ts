'use server'

import { revalidatePath, revalidateTag } from 'next/cache'
import { db } from '@/db'
import { requireCanManageResource } from '@/server/require-editor'
import {
	contentResource,
	contentResourceTag as contentResourceTagTable,
} from '@/db/schema'
import {
	NewPost,
	PostAction,
	PostActionSchema,
	PostSchema,
	PostUpdate,
} from '@/lib/posts'
import { getServerAuthSession } from '@/server/auth'
import { requireAttachableVideo } from '@/server/video-parent-access'
import { subject } from '@casl/ability'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import 'server-only'

import { EggheadApiError } from '@/errors/egghead-api-error'
import { POST_CREATED_EVENT } from '@/inngest/events/post-created'
import { inngest } from '@/inngest/inngest.server'
import { getOGImageUrlForResourceAPI } from '@/utils/get-og-image-url-for-resource'

import { ContentResource } from '@coursebuilder/core/schemas'

import {
	getEggheadUserProfile,
	syncEggheadResourceInstructor,
	writeLegacyTaggingsToEgghead,
} from '../egghead'
import { writeNewPostToDatabase } from '../posts-new-query'
import { ClientPostUpdateSchema, trustedPostUpdate } from './client-update'
import { getPost } from './read'
import {
	deletePostFromDatabase,
	writePostUpdateToDatabase,
} from './write-internal'

/**
 * Deletes a post by its ID
 * Performs authorization check and handles revalidation of cache/paths
 */
export async function deletePost(id: string) {
	console.log('deleting post', id)
	const { session, ability } = await getServerAuthSession()
	const user = session?.user
	const postData = await getPost(id)

	const post = PostSchema.nullish().parse(postData)

	if (!post) {
		throw new Error(`Post with id ${id} not found.`)
	}

	if (!user || !ability.can('delete', subject('Content', post))) {
		throw new Error('Unauthorized')
	}

	await deletePostFromDatabase(id)

	revalidateTag('posts', 'max')
	revalidateTag(id, 'max')
	revalidatePath('/posts')

	return true
}

/**
 * Creates a new post based on the provided input
 * Performs authorization check and sends event notification
 */
export async function createPost(input: NewPost) {
	const { session, ability } = await getServerAuthSession()

	if (!session?.user?.id || !ability.can('create', 'Content')) {
		throw new Error('Unauthorized')
	}

	// A video the caller can't attach refuses the whole create rather than
	// quietly making a post without it (sec-20261214-041).
	if (input.videoResourceId) {
		await requireAttachableVideo(ability, input.videoResourceId)
	}

	try {
		const profile = await getEggheadUserProfile(session.user.id)

		if (!profile?.instructor?.id) {
			console.error(
				JSON.stringify({
					event: 'create_post_no_instructor',
					userId: session.user.id,
					eggheadUserId: profile?.id,
					hasInstructor: !!profile?.instructor,
				}),
			)
			throw new Error('No egghead instructor id found for user')
		}

		const post = await writeNewPostToDatabase({
			title: input.title,
			videoResourceId: input.videoResourceId || undefined,
			postType: input.postType,
			eggheadInstructorId: profile.instructor.id,
			eggheadUserId: profile.id,
			createdById: session.user.id,
		})

		if (post) {
			await inngest.send({
				name: POST_CREATED_EVENT,
				data: {
					post: post,
				},
			})

			revalidateTag('posts', 'max')

			return post
		} else {
			throw new Error('🚨 Error creating post: Post not found')
		}
	} catch (error) {
		console.error(
			JSON.stringify({
				event: 'create_post_failed',
				userId: session.user.id,
				postType: input.postType,
				title: input.title,
				error: error instanceof Error ? error.message : String(error),
				cause:
					error instanceof Error && error.cause
						? JSON.stringify(error.cause)
						: undefined,
			}),
		)
		throw error
	}
}

/**
 * Updates a post based on the provided input and action
 * Performs authorization check and handles revalidation
 */
export async function updatePost(
	input: PostUpdate,
	action: PostAction = 'save',
) {
	const { session, ability } = await getServerAuthSession()
	const user = session?.user

	// PostUpdate is only a compile-time type here; the client can send any
	// fields. Parse against the client allowlist before anything else.
	const parsedInput = ClientPostUpdateSchema.safeParse(input)
	if (!parsedInput.success) {
		throw new Error('Invalid post update')
	}

	const currentPost = await getPost(parsedInput.data.id)

	if (!currentPost) {
		throw new Error(`Post with id ${parsedInput.data.id} not found.`)
	}

	// The action arrives from the client. A contributor holds an unconditional
	// create Content, so an unparsed 'create' would pass for any post; parse it
	// and require update on this row as well (sec-20261214-041).
	const parsedAction = PostActionSchema.safeParse(action)
	if (
		!user ||
		!parsedAction.success ||
		!ability.can(parsedAction.data, subject('Content', currentPost)) ||
		!ability.can('update', subject('Content', currentPost))
	) {
		throw new Error('Unauthorized')
	}

	revalidateTag('posts', 'max')

	// Server-owned fields (the egghead lesson and playlist ids among them)
	// always come from the stored row; see ClientPostUpdateSchema.
	return writePostUpdateToDatabase({
		currentPost,
		postUpdate: await trustedPostUpdate(currentPost, parsedInput.data, ability),
		action: parsedAction.data,
		updatedById: user.id,
	})
}

/**
 * Adds a tag to a post
 * Updates egghead taggings
 */
export async function addTagToPost(postId: string, tagId: string) {
	await requireCanManageResource(postId)
	await db.insert(contentResourceTagTable).values({
		contentResourceId: postId,
		tagId,
	})
	await writeLegacyTaggingsToEgghead(postId)

	const post = await db.query.contentResource.findFirst({
		where: eq(contentResource.id, postId),
		with: {
			tags: true,
		},
	})

	if (post?.tags.length === 1) {
		await db
			.update(contentResource)
			.set({
				fields: {
					...post.fields,
					primaryTagId: tagId,
				},
			})
			.where(eq(contentResource.id, postId))
	}

	// Revalidate cache for events
	if (post?.type === 'event') {
		revalidateTag('events', 'max')
	}
}

/**
 * Sets the primary tag for a post
 */
export async function setPrimaryTagToPost(postId: string, tagId: string) {
	await requireCanManageResource(postId)
	const post = await db.query.contentResource.findFirst({
		where: eq(contentResource.id, postId),
	})

	if (!post) {
		throw new Error(`Post with id ${postId} not found.`)
	}

	await db
		.update(contentResource)
		.set({
			fields: {
				...post.fields,
				primaryTagId: tagId,
			},
		})
		.where(eq(contentResource.id, postId))
}

/**
 * Removes a tag from a post
 * Updates egghead taggings
 */
export async function removeTagFromPost(postId: string, tagId: string) {
	await requireCanManageResource(postId)
	const post = await db.query.contentResource.findFirst({
		where: eq(contentResource.id, postId),
	})

	await db
		.delete(contentResourceTagTable)
		.where(
			and(
				eq(contentResourceTagTable.contentResourceId, postId),
				eq(contentResourceTagTable.tagId, tagId),
			),
		)
	await writeLegacyTaggingsToEgghead(postId)

	if (post?.fields?.primaryTagId === tagId) {
		await db
			.update(contentResource)
			.set({
				fields: {
					...post.fields,
					primaryTagId: null,
				},
			})
			.where(eq(contentResource.id, postId))
	}

	// Revalidate cache for events
	if (post?.type === 'event') {
		revalidateTag('events', 'max')
	}
}

/**
 * Updates the instructor for a post
 * Manages authorization and syncs with egghead
 */
export async function updatePostInstructor(postId: string, userId: string) {
	const { ability, session } = await getServerAuthSession()

	if (!session?.user?.id || ability.cannot('manage', 'all')) {
		throw new Error('Unauthorized')
	}

	const originalPost = await getPost(postId)

	await db
		.update(contentResource)
		.set({
			createdById: userId,
		})
		.where(eq(contentResource.id, postId))

	try {
		await syncEggheadResourceInstructor(postId, userId)
	} catch (error) {
		console.error(
			`Error syncing egghead resource instructor with id ${userId} for post ${postId}, rolling db back to id ${originalPost?.createdById}`,
			error,
		)

		await db
			.update(contentResource)
			.set({
				createdById: originalPost?.createdById,
			})
			.where(eq(contentResource.id, postId))
	}
}
