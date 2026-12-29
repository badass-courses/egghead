'use server'

import { revalidatePath, revalidateTag } from 'next/cache'
import { db } from '@/db'
import { requireCanManageResource } from '@/server/require-editor'
import {
	contentResource,
	tag,
	contentResourceTag as contentResourceTagTable,
} from '@/db/schema'
import {
	NewPost,
	PostAccess,
	PostAccessSchema,
	PostAction,
	PostActionSchema,
	PostSchema,
} from '@/lib/posts'
import { getServerAuthSession } from '@/server/auth'
import { requireAttachableVideo } from '@/server/video-parent-access'
import { subject } from '@casl/ability'
import { and, asc, eq, isNull } from 'drizzle-orm'

import 'server-only'

import { POST_CREATED_EVENT } from '@/inngest/events/post-created'
import { inngest } from '@/inngest/inngest.server'
import {
	refreshPostInTypeSense,
	upsertPostToTypeSense,
} from '../typesense/post'

import {
	syncEggheadResourceInstructor,
	writeLegacyTaggingsToEgghead,
} from '../egghead'
import {
	authorTypeId,
	newPostSchema,
	requireAuthor,
	requirePostCreationOpen,
	usesCourseBuilderPosts,
	writeNewPostToDatabase,
} from '../posts-new-query'
import {
	ClientPostUpdateSchema,
	sentAccess,
	trustedPostUpdate,
	type ClientPostUpdate,
} from './client-update'
import { creditsToMove, moveTeacherCredit } from './credits'
import { getPost } from './read'
import { refreshWeb } from './refresh-web'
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

	const data = newPostSchema().parse({
		...input,
		videoResourceId: input.videoResourceId?.trim() || undefined,
	})
	if (data.videoResourceId) {
		await requireAttachableVideo(ability, data.videoResourceId)
	}
	const post = await writeNewPostToDatabase({
		...data,
		createdById: session.user.id,
	})
	try {
		await inngest.send({ name: POST_CREATED_EVENT, data: { post } })
	} catch (error) {
		// The post exists. An error here would send its author off to make another.
		console.error(`Post ${post.id} created, but its event was not sent`, error)
	}
	revalidateTag('posts', 'max')
	return post
}

/**
 * Updates a post based on the provided input and action
 * Performs authorization check and handles revalidation
 *
 * `chosenAccess` is what the author picked. It counts even if it already applies:
 * a lesson that is paid because of its course can be set to paid for itself, by a
 * caller that passes it. The editor's form only passes a value it didn't show.
 */
export async function updatePost(
	input: ClientPostUpdate,
	action: PostAction = 'save',
	chosenAccess?: PostAccess,
) {
	const { session, ability } = await getServerAuthSession()
	const user = session?.user

	// PostUpdate is only a compile-time type here; the client can send any
	// fields. Parse against the client allowlist before anything else.
	const parsedInput = ClientPostUpdateSchema.safeParse(input)
	const chosen = PostAccessSchema.optional().safeParse(chosenAccess)
	if (!parsedInput.success || !chosen.success) {
		throw new Error('Invalid post update')
	}

	const currentPost = await getPost(parsedInput.data.id, {
		initializeVersion: !usesCourseBuilderPosts(),
	})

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
		chosenAccess: chosen.data ?? sentAccess(currentPost, parsedInput.data),
		action: parsedAction.data,
		updatedById: user.id,
	})
}

async function changeCourseBuilderTag(
	postId: string,
	tagId: string,
	action: 'add' | 'remove' | 'primary',
) {
	const { resource } = await requireCanManageResource(postId)
	await db.transaction(async (tx) => {
		const [post] = await tx
			.select()
			.from(contentResource)
			.where(
				and(
					eq(contentResource.id, postId),
					eq(contentResource.createdById, resource.createdById),
					isNull(contentResource.deletedAt),
				),
			)
			.for('update')
		if (!post) throw new Error('Post unavailable')

		if (action === 'add') {
			const existing = await tx.query.tag.findFirst({
				where: and(eq(tag.id, tagId), isNull(tag.deletedAt)),
			})
			if (!existing || existing.id !== tagId) throw new Error('Unknown tag')
			await tx
				.insert(contentResourceTagTable)
				.values({ contentResourceId: postId, tagId })
		} else if (action === 'remove') {
			await tx
				.delete(contentResourceTagTable)
				.where(
					and(
						eq(contentResourceTagTable.contentResourceId, postId),
						eq(contentResourceTagTable.tagId, tagId),
					),
				)
		}

		const edges = await tx.query.contentResourceTag.findMany({
			where: eq(contentResourceTagTable.contentResourceId, postId),
			orderBy: [
				asc(contentResourceTagTable.position),
				asc(contentResourceTagTable.tagId),
			],
		})
		const primary = action === 'primary' ? tagId : post.fields?.primaryTagId
		const attached = edges.some((edge) => edge.tagId === primary)
		if (action === 'primary' && !attached)
			throw new Error('Tag is not attached')
		const primaryTagId = attached ? primary : (edges[0]?.tagId ?? null)
		await tx
			.update(contentResource)
			.set({ fields: { ...post.fields, primaryTagId } })
			.where(eq(contentResource.id, postId))
	})
	revalidateTag('posts', 'max')
	if (resource.type === 'event') revalidateTag('events', 'max')
	if (resource.type === 'post') {
		refreshWeb([postId])
		await refreshPostInTypeSense(postId)
	}
}

/**
 * Adds a tag to a post
 * Updates egghead taggings
 */
export async function addTagToPost(postId: string, tagId: string) {
	if (usesCourseBuilderPosts())
		return changeCourseBuilderTag(postId, tagId, 'add')
	const { resource } = await requireCanManageResource(postId)
	await db.insert(contentResourceTagTable).values({
		contentResourceId: postId,
		tagId,
	})
	if (resource.type === 'post') refreshWeb([postId])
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
	if (usesCourseBuilderPosts())
		return changeCourseBuilderTag(postId, tagId, 'primary')
	const { resource } = await requireCanManageResource(postId)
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
	if (resource.type === 'post') refreshWeb([postId])
}

/**
 * Removes a tag from a post
 * Updates egghead taggings
 */
export async function removeTagFromPost(postId: string, tagId: string) {
	if (usesCourseBuilderPosts())
		return changeCourseBuilderTag(postId, tagId, 'remove')
	const { resource } = await requireCanManageResource(postId)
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
	if (resource.type === 'post') refreshWeb([postId])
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

	requirePostCreationOpen()
	const native = usesCourseBuilderPosts()
	let typeId: string | undefined
	if (!native) {
		// egghead.io goes before us. When it refuses, nothing here has changed yet.
		// So whatever would stop us has to do that before we ask.
		typeId = await authorTypeId(db)
		await creditsToMove(db, postId)
		try {
			await syncEggheadResourceInstructor(postId, userId)
		} catch (error) {
			console.error(
				`Instructor ${userId} for post ${postId}: nothing changed here, egghead.io may have`,
				error,
			)
			throw error
		}
	}

	const change = db.transaction(async (tx) => {
		const [post] = await tx
			.select()
			.from(contentResource)
			.where(
				and(
					eq(contentResource.id, postId),
					...(native ? [eq(contentResource.type, 'post')] : []),
					isNull(contentResource.deletedAt),
				),
			)
			.for('update')
		if (!post || post.id !== postId) throw new Error('Post unavailable')
		typeId ??= await requireAuthor(tx, userId)
		await moveTeacherCredit(tx, post, userId, typeId)
		await tx
			.update(contentResource)
			.set({ createdById: userId })
			.where(eq(contentResource.id, postId))
	})
	try {
		await change
	} catch (error) {
		if (!native)
			console.error(
				`Post ${postId}: egghead.io was asked to name ${userId} as the instructor (it ignores courses). The change failed here, so our row, record and search should still name the one before.`,
				error,
			)
		throw error
	}
	if (native) revalidateTag('posts', 'max')
	refreshWeb([postId])
	if (native) return refreshPostInTypeSense(postId)

	try {
		const post = await getPost(postId)
		if (!post) throw new Error('Post unavailable')
		await upsertPostToTypeSense(post, 'save')
	} catch (error) {
		console.error(`Post ${postId} has a new instructor, but not in search`, error)
	}
}
