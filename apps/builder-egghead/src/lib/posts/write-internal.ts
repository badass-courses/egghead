import 'server-only'

import { revalidatePath, revalidateTag } from 'next/cache'
import { courseBuilderAdapter, db } from '@/db'
import {
	contentContributions,
	contentResource,
	contentResourceResource,
	contentResourceTag as contentResourceTagTable,
	tag,
} from '@/db/schema'
import {
	generateContentHash,
	Post,
	PostAccess,
	PostAction,
	PostSchema,
	PostUpdate,
	updatePostSlug,
} from '@/lib/posts'
import { courseAccessFromFields } from '@egghead/core/course-access'
import { guid } from '@coursebuilder/utils/guid'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import readingTime from 'reading-time'

import { getMuxAsset } from '@coursebuilder/video-processing/mux'

import {
	clearLessonPublishedAt,
	clearPlaylistPublishedAt,
	createEggheadLessonVersion,
	determineEggheadAccess,
	determineEggheadLessonState,
	determineEggheadVisibilityState,
	endEggheadLesson,
	endEggheadPlaylist,
	setLessonPublishedAt,
	setPlaylistPublishedAt,
	updateEggheadLesson,
	updateEggheadPlaylist,
	writeLegacyTaggingsToEgghead,
} from '../egghead'
import { createNewPostVersion } from '../posts-version-query'
import { EggheadTag } from '../tags'
import { requireEggheadProfile, usesCourseBuilderPosts } from '../posts-new-query'
import {
	refreshCourseChildren,
	refreshPostInTypeSense,
	upsertPostToTypeSense,
} from '../typesense/post'
import { getPost } from './read'
import { pagesBeforeDelete, refreshWeb } from './refresh-web'
import { savePostFields } from './save-fields'
import { accessMarks } from './site-access'

/**
 * Unguarded post writers. Server-only, so none of them gets a Next action id.
 * Callers check the caller first: the guarded actions in ./write, the
 * device-token API routes (getUserAbilityForRequest plus a row check) and
 * Inngest (sec-20261214-041).
 */

function requirePublishingOpen() {
	if (process.env.BUILDER_PUBLISHING_PAUSED === 'true')
		throw new Error('Publishing paused')
}

// The staged refresh helpers intentionally do nothing with the index off.
// A CB-only writer must never report such a refresh as successful.
export function requireStagedIndex() {
	if (process.env.BUILDER_CB_INDEX !== 'true')
		throw new Error('CourseBuilder indexing required')
	if (process.env.BUILDER_INDEX_PAUSED === 'true')
		throw new Error('Post indexing paused')
}

export function invalidatePosts(ids: Iterable<string>, slugs: string[] = []) {
	revalidateTag('posts', 'max')
	revalidateTag('egghead-content', 'max')
	for (const id of ids) revalidateTag(id, 'max')
	revalidatePath('/posts', 'layout')
	for (const slug of new Set(slugs)) revalidatePath(`/${slug}`)
}

async function replaceCourseBuilderTags(postId: string, tags: EggheadTag[]) {
	requireStagedIndex()
	const ids = [...new Set(tags.map(({ id }) => id))]
	await db.transaction(async (tx) => {
		const [post] = await tx
			.select()
			.from(contentResource)
			.where(
				and(
					eq(contentResource.id, postId),
					eq(contentResource.type, 'post'),
					isNull(contentResource.deletedAt),
				),
			)
			.for('update')
		if (!post || post.id !== postId) throw new Error('Post unavailable')

		if (ids.length) {
			const found = await tx.query.tag.findMany({
				where: and(inArray(tag.id, ids), isNull(tag.deletedAt)),
				columns: { id: true },
			})
			const known = new Set(found.map(({ id }) => id))
			if (ids.some((id) => !known.has(id))) throw new Error('Unknown tag')
		}
		await tx
			.delete(contentResourceTagTable)
			.where(eq(contentResourceTagTable.contentResourceId, postId))
		if (ids.length) {
			await tx
				.insert(contentResourceTagTable)
				.values(
					ids.map((tagId, position) => ({
						contentResourceId: postId,
						tagId,
						position,
					})),
				)
		}
		const primary = post.fields?.primaryTagId
		const primaryTagId = ids.includes(primary) ? primary : (ids[0] ?? null)
		await tx
			.update(contentResource)
			.set({ fields: { ...post.fields, primaryTagId } })
			.where(eq(contentResource.id, postId))
	})
	invalidatePosts([postId])
	refreshWeb([postId])
	await refreshPostInTypeSense(postId)
}

/**
 * Updates all tags for a post in a transaction
 */
export async function updatePostTags(postId: string, tags: EggheadTag[]) {
	requirePublishingOpen()
	if (usesCourseBuilderPosts()) return replaceCourseBuilderTags(postId, tags)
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
		.then(() => {
			refreshWeb([postId])
			return writeLegacyTaggingsToEgghead(postId)
		})
}

/**
 * Writes post updates to the database and syncs with external systems
 */
export async function writePostUpdateToDatabase(input: {
	currentPost?: Post
	postUpdate: PostUpdate
	/** Left out, nobody chose it: the save says nothing about it. */
	chosenAccess?: PostAccess
	action: PostAction
	updatedById: string
}) {
	requirePublishingOpen()
	const {
		currentPost = await getPost(input.postUpdate.id),
		chosenAccess,
		action = 'save',
		updatedById,
	} = input
	const postUpdate = chosenAccess
		? {
				...input.postUpdate,
				fields: { ...input.postUpdate.fields, access: chosenAccess },
			}
		: input.postUpdate

	if (!currentPost) {
		throw new Error(`Post with id ${input.postUpdate.id} not found.`)
	}

	if (!postUpdate.fields.title) {
		throw new Error('Title is required')
	}

	const postSlug = updatePostSlug(currentPost, postUpdate.fields.title)
	const local = usesCourseBuilderPosts()
	const { eggheadLessonId } = currentPost.fields
	// Set whenever this save needs a version, because the fields hashed below are
	// the ones stored. The hashes can only differ if someone else's save landed
	// in between, and that save adds its own version.
	let eggheadUserId: number | undefined
	if (!local) {
		const nextHash = generateContentHash({
			...currentPost,
			fields: { ...currentPost.fields, ...postUpdate.fields, slug: postSlug },
		})
		// A changed lesson gets a new version in this person's name. Look them up
		// first: from here on, a failure would leave the edit half saved.
		if (eggheadLessonId && nextHash !== versionHash(currentPost))
			eggheadUserId = (await requireEggheadProfile(updatedById)).id
		const postGuid = postSlug.split('~')[1] || guid()
		await syncLegacyPost(
			currentPost,
			postUpdate,
			action,
			postSlug,
			postGuid,
			chosenAccess,
		)
	}

	const fields = local
		? await publicationFields(currentPost, postUpdate, action, postSlug)
		: legacyFields(postUpdate, postSlug, chosenAccess)

	await savePostFields(currentPost.id, fields)

	if (local)
		invalidatePosts([currentPost.id], [currentPost.fields.slug, postSlug])
	refreshWeb([currentPost.id], [currentPost.fields.slug])
	const updatedPost = await getPost(currentPost.id)

	if (!updatedPost || (local && updatedPost.id !== currentPost.id)) {
		throw new Error(`Post with id ${currentPost.id} not found.`)
	}

	const newContentHash = generateContentHash(updatedPost)

	// getPost may already have initialized the version on this read.
	const previous = local ? updatedPost : currentPost

	try {
		if (newContentHash !== versionHash(previous)) {
			await createNewPostVersion(updatedPost, updatedById)
			if (local) updatedPost.currentVersionId = `version~${newContentHash}`
			else if (eggheadLessonId && eggheadUserId) {
				await createEggheadLessonVersion({
					eggheadLessonId,
					eggheadUserId,
					versionNote: 'Post metadata updated',
				})
			} else if (eggheadLessonId) {
				console.error(
					`Post ${updatedPost.id} got no egghead.io version: nobody was looked up`,
				)
			}
		}
	} catch (error) {
		// The edit is saved by now, so carry on and update search.
		if (local) throw error
		console.error(`Post ${updatedPost.id} saved without a new version`, error)
	}

	try {
		await upsertPostToTypeSense(updatedPost, action)
	} catch (error) {
		if (local) throw error
		console.error('Error in upsertPostToTypeSense', error)
	}

	return updatedPost
}

/**
 * Only what was sent, so that it goes over the row as it is when it's saved. A
 * save in which nobody chose the access says nothing about it, neither here nor
 * in Rails. What getPost showed may be derived, or changed by someone else since.
 */
function legacyFields(
	{ fields: { access: _shown, ...sent } }: PostUpdate,
	slug: string,
	chosenAccess: PostAccess | undefined,
) {
	return { ...sent, slug, ...(chosenAccess && accessMarks(chosenAccess)) }
}

const versionHash = (post: Post) => post.currentVersionId?.split('~')[1]

async function syncLegacyPost(
	currentPost: Post,
	postUpdate: PostUpdate,
	action: PostAction,
	postSlug: string,
	postGuid: string,
	chosenAccess: PostAccess | undefined,
) {
	const lessonState = await determineEggheadLessonState(
		action,
		postUpdate.fields.state,
	)

	const lessonVisibilityState = await determineEggheadVisibilityState(
		postUpdate.fields.visibility,
		postUpdate.fields.state,
	)

	const isPublished = postUpdate.fields.state === 'published'

	const access = chosenAccess && (await determineEggheadAccess(chosenAccess))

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
			accessState: chosenAccess,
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
}

type StoredResource = typeof contentResource.$inferSelect

async function linkedCourses(id: string) {
	const edges = await db.query.contentResourceResource.findMany({
		where: and(
			eq(contentResourceResource.resourceId, id),
			isNull(contentResourceResource.deletedAt),
		),
		with: {
			resourceOf: {
				with: {
					resourceOf: {
						where: isNull(contentResourceResource.deletedAt),
						with: { resourceOf: true },
					},
				},
			},
		},
	})
	// Draft courses and sections also count. Publishing a course must not
	// accidentally turn a paid lesson edited during preparation into a preview.
	const courses = new Map<string, StoredResource>()
	for (const { resourceOf: parent } of edges) {
		if (!parent || parent.deletedAt) continue
		const candidates =
			parent.type === 'section'
				? parent.resourceOf.map((edge) => edge.resourceOf)
				: [parent]
		for (const course of candidates) {
			if (
				course &&
				!course.deletedAt &&
				(course.type === 'course' || course.fields?.postType === 'course')
			)
				courses.set(course.id, course)
		}
	}
	return courses
}

// getPost strips imported access markers and defaults a missing access to pro.
// When the editor has not changed access, respect the learner reader's precedence.
function storedAccess(
	fields: Record<string, unknown>,
	update: PostUpdate['fields'],
	eligible: boolean,
) {
	if (update.postType === 'course') return courseAccessFromFields(fields)
	if (update.postType !== 'lesson') return 'free'

	for (const paid of [fields.isProContent, fields.is_pro_content])
		if (typeof paid === 'boolean') return paid ? 'pro' : 'free'

	// Legacy drafts can carry paid defaults even before a course is attached.
	if (!eligible && fields.state === 'draft') return 'free'
	if (typeof fields.freeAccess === 'boolean')
		return fields.freeAccess ? 'free' : 'pro'
	if (fields.free_forever === true) return 'free'
	// A missing access (or free_forever: false alone) is not paid intent
	// for a standalone lesson. Only linked lessons default to paid.
	if (!eligible) return fields.access === 'pro' ? 'pro' : 'free'
	if (fields.free_forever === false) return 'pro'
	if (fields.access == null && fields.freeForever === true) return 'free'
	return update.access
}

async function publicationFields(
	current: Post,
	update: PostUpdate,
	action: PostAction,
	slug: string,
) {
	requireStagedIndex()
	const row = await db.query.contentResource.findFirst({
		where: eq(contentResource.id, current.id),
	})
	if (
		!row ||
		row.id !== current.id ||
		row.type !== 'post' ||
		row.deletedAt ||
		row.createdById !== current.createdById ||
		row.fields?.state === 'deleted'
	)
		throw new Error('Post unavailable')
	const stored = row.fields ?? {}
	const { postType, visibility } = update.fields
	const eligible =
		postType === 'course' ||
		(postType === 'lesson' && (await linkedCourses(current.id)).size > 0)
	const access =
		current.fields.access === update.fields.access
			? storedAccess(stored, update.fields, eligible)
			: eligible ||
			  (update.fields.access === 'pro' && storedAccess(stored, update.fields, eligible) === 'pro')
				? update.fields.access
				: 'free'
	const state = {
		save: current.fields.state,
		publish: 'published',
		unpublish: 'draft',
		archive: 'archived',
	}[action]
	// Public timestamps disappear on archive or unpublish. Keep the first
	// publication on the stored row so a later publish retains its feed date.
	const firstPublishedAt =
		stored.firstPublishedAt ??
		(stored.state === 'published'
			? (stored.publishedAt ?? stored.published_at)
			: null) ??
		(state === 'published' ? new Date().toISOString() : null)
	const publishedAt = state === 'published' ? firstPublishedAt : null
	return {
		...update.fields,
		slug,
		state,
		// A legacy private marker may be the only thing keeping a post hidden.
		// An ordinary title edit must not clear it.
		visibilityState:
			action === 'save' && visibility === current.fields.visibility
				? (stored.visibilityState ?? visibility)
				: visibility,
		firstPublishedAt,
		publishedAt,
		published_at: publishedAt,
		access,
		accessState: access,
		isProContent: access === 'pro',
		freeForever: access === 'free',
	}
}

/**
 * Retire the post in CourseBuilder or use the legacy Rails delete path.
 */
export async function deletePostFromDatabase(id: string) {
	requirePublishingOpen()
	const post = PostSchema.nullish().parse(await getPost(id))

	if (!post) {
		throw new Error(`Post with id ${id} not found.`)
	}

	if (usesCourseBuilderPosts()) {
		if (post.id !== id || post.type !== 'post')
			throw new Error('Post unavailable')
		await deleteCourseBuilderResource(id, 'post', post.fields.slug)
		return true
	}

	if (post.fields.eggheadLessonId) {
		await endEggheadLesson(post.fields.eggheadLessonId)
	} else if (post.fields.eggheadPlaylistId) {
		await endEggheadPlaylist(post.fields.eggheadPlaylistId)
	}

	const pages = await pagesBeforeDelete(id)
	// The versions stay: they are the only way back to a deleted post's text.
	await db.transaction(async (tx) => {
		await tx
			.delete(contentResourceResource)
			.where(eq(contentResourceResource.resourceOfId, id))
		await tx
			.delete(contentContributions)
			.where(eq(contentContributions.contentId, id))
		await tx.delete(contentResource).where(eq(contentResource.id, id))
	})
	refreshWeb([id], [post.fields.slug], pages)

	return true
}

// Keep the outline and tags available for recovery. The retained edges also
// let search rebuild lesson paths after the parent stops being visible.
export async function deleteCourseBuilderResource(
	id: string,
	type: 'post' | 'section',
	slug?: string,
) {
	requireStagedIndex()
	const row = await db.transaction(async (tx) => {
		const [resource] = await tx
			.select()
			.from(contentResource)
			.where(
				and(
					eq(contentResource.id, id),
					eq(contentResource.type, type),
					isNull(contentResource.deletedAt),
				),
			)
			.for('update')
		if (!resource) throw new Error('Resource unavailable')
		await tx
			.update(contentResource)
			.set({
				deletedAt: new Date(),
				fields: { ...resource.fields, state: 'deleted' },
			})
			.where(eq(contentResource.id, id))
		return resource
	})
	invalidatePosts([id], slug ? [slug] : [])
	refreshWeb([id])
	await Promise.all([
		type === 'post' && refreshPostInTypeSense(id),
		(type === 'section' || row.fields?.postType === 'course') &&
			refreshCourseChildren(id),
		refreshLinkedCourses(id),
	])
}

async function refreshLinkedCourses(id: string) {
	const courses = await linkedCourses(id)
	if (!courses.size) return
	invalidatePosts(courses.keys())
	await Promise.all(
		[...courses.values()]
			.filter((course) => course.type === 'post')
			.map((course) => refreshPostInTypeSense(course.id)),
	)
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
