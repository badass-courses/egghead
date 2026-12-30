import 'server-only'

import { revalidateTag } from 'next/cache'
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
	PostState,
	PostStateSchema,
	postVersion,
	PostUpdate,
	updatePostSlug,
	firstPublication,
	wasPublic,
} from '@/lib/posts'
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
	removePostFromTypeSense,
	upsertPostToTypeSense,
} from '../typesense/post'
import type { ClientPostUpdate } from './client-update'
import type { ContentAudit } from '@egghead/core/content'
import { recordPostWrite } from './post-audit'
import { getPost } from './read'
import { pagesBeforeDelete, refreshWeb } from './refresh-web'
import { savePostFields } from './save-fields'
import { accessMarks, trackCoursePublication, type LessonAccessChange } from './site-access'
import { eachInTurn } from '../utils/each-in-turn'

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

export function invalidatePosts(ids: Iterable<string>) {
	revalidateTag('posts', 'max')
	revalidateTag('egghead-content', 'max')
	for (const id of ids) revalidateTag(id, 'max')
}

export class UnknownTag extends Error {
	constructor(readonly id: string) {
		super('Unknown tag')
	}
}

export async function replaceCourseBuilderTags(
	postId: string,
	ids: string[],
	device?: { ownerId: string; primaryTagId: string | null; audit: ContentAudit },
) {
	requirePublishingOpen()
	requireStagedIndex()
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
		if (device && (!post || post.fields?.state === 'deleted'))
			throw new PostStateConflict('deleted')
		if (!post || post.id !== postId) throw new Error('Post unavailable')

		if (device && post.createdById !== device.ownerId)
			throw new PostOwnerConflict('Post unavailable')
		if (ids.length) {
			const found = await tx.query.tag.findMany({
				where: and(inArray(tag.id, ids), isNull(tag.deletedAt)),
				columns: { id: true },
			})
			const known = new Set(found.map(({ id }) => id))
			for (const id of ids) if (!known.has(id)) throw new UnknownTag(id)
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
		const primaryTagId = device
			? device.primaryTagId
			: ids.includes(primary) ? primary : (ids[0] ?? null)
		await tx
			.update(contentResource)
			.set({ fields: { ...post.fields, primaryTagId, ...recordPostWrite(post.fields, device?.audit) } })
			.where(eq(contentResource.id, postId))
	})
	try {
		invalidatePosts([postId])
		refreshWeb([postId])
		await refreshPostInTypeSense(postId)
	} catch (error) {
		if (!device) throw error
		throw new PostUpdateIncomplete(error, postId)
	}
}

/**
 * Updates all tags for a post in a transaction
 */
export async function updatePostTags(postId: string, tags: EggheadTag[]) {
	requirePublishingOpen()
	if (usesCourseBuilderPosts())
		return replaceCourseBuilderTags(postId, [...new Set(tags.map(({ id }) => id))])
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
	postUpdate: ClientPostUpdate
	/** Left out, nobody chose it: the save says nothing about it. */
	chosenAccess?: PostAccess
	lastKnownState?: PostState
	action: PostAction
	updatedById: string
	device?: {
		audit: ContentAudit
		draftOnly?: boolean
		titleSupplied: boolean
		reportAccess?: (changes: LessonAccessChange[]) => void
		version?: string
		videoResourceId?: string
	}
}) {
	requirePublishingOpen()
	const local = usesCourseBuilderPosts()
	if (input.device && !local) throw new Error('CourseBuilder posts required')
	const {
		currentPost = await getPost(input.postUpdate.id, { initializeVersion: !local }),
		chosenAccess,
		lastKnownState,
		action = 'save',
		updatedById,
	} = input

	if (!currentPost) {
		throw new Error(`Post with id ${input.postUpdate.id} not found.`)
	}

	const stored = currentPost.fields
	const sent = input.postUpdate.fields
	const postUpdate: PostUpdate = {
		...input.postUpdate,
		fields: {
			...sent,
			postType: sent.postType ?? stored.postType,
			visibility: sent.visibility ?? stored.visibility,
			access: chosenAccess ?? stored.access,
			state: sent.state ?? stored.state,
			body: sent.body === undefined ? stored.body : sent.body,
		},
	}

	if (!postUpdate.fields.title && (!input.device || input.device.titleSupplied)) {
		throw new Error('Title is required')
	}

	const postSlug = updatePostSlug(currentPost, postUpdate.fields.title)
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

	if (local) requireStagedIndex()
	const patch = sentFields(sent)
	// A partial edit leaves a concurrent title and its address together.
	const keepTitle = input.device && !input.device.titleSupplied
	if (keepTitle) {
		delete patch.title
		delete patch.slug
	}
	const changes = await savePostFields(
		currentPost.id,
		{
			...patch,
			...(!local && { slug: postSlug }),
			...(chosenAccess && accessMarks(chosenAccess)),
		},
		local
			? {
					updatedById,
					audit: input.device?.audit,
					videoResourceId: input.device?.videoResourceId,
					publishing: action === 'publish',
					checkCourseAccess: !!input.device?.reportAccess,
					publicationFields: (row) => {
						const publication = publicationFields(
							row,
							currentPost,
							sent.visibility,
							action,
							lastKnownState,
							input.device?.draftOnly,
							input.device?.version,
						)
						if (keepTitle) return publication
						// From the locked row: it may have been published since we read it.
						const slug = updatePostSlug(row, sent.title, { ...patch, ...publication })
						return { ...publication, slug }
					},
				}
			: undefined,
	)

	if (changes) input.device?.reportAccess?.(changes)
	if (local)
		return finishCourseBuilderUpdate(currentPost, action, !!input.device)

	refreshWeb([currentPost.id], [currentPost.fields.slug])
	const updatedPost = await getPost(currentPost.id)
	if (!updatedPost) {
		throw new Error(`Post with id ${currentPost.id} not found.`)
	}

	const newContentHash = generateContentHash(updatedPost)
	try {
		if (newContentHash !== versionHash(currentPost)) {
			await createNewPostVersion(updatedPost, updatedById)
			if (eggheadLessonId && eggheadUserId) {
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
		console.error(`Post ${updatedPost.id} saved without a new version`, error)
	}

	try {
		await upsertPostToTypeSense(updatedPost, action)
	} catch (error) {
		console.error('Error in upsertPostToTypeSense', error)
	}

	return updatedPost
}

export class PostUpdateIncomplete extends Error {
	warnings?: string[]
	constructor(
		cause: unknown,
		readonly id: string,
		readonly operation: 'save' | 'delete' = 'save',
	) {
		super('Your changes were saved, but finishing the update failed.', { cause })
	}
}

async function finishCourseBuilderUpdate(
	current: Post,
	action: PostAction,
	device: boolean,
) {
	const { id } = current
	try {
		invalidatePosts([id])
		refreshWeb([id], [current.fields.slug])
		const post = await getPost(id, { initializeVersion: false })
		if (!post) {
			// An unreadable post also returns null. Confirm the deletion by ID.
			const row = await db.query.contentResource.findFirst({
				where: eq(contentResource.id, id),
				columns: { deletedAt: true },
			})
			if (row?.deletedAt)
				throw new PostStateConflict(
					'deleted',
					'Your changes were saved. The post was then deleted.',
				)
		}
		if (!post || post.id !== id) throw new Error('Post unavailable')
		await upsertPostToTypeSense(post, action)
		return post
	} catch (error) {
		// The edit is committed. Refresh by ID even if we could not load the post.
		try {
			await refreshPostInTypeSense(id)
		} catch {
			// The indexer logs its own failure. Keep the original result for the caller.
		}
		if (!device && error instanceof PostStateConflict) throw error
		throw new PostUpdateIncomplete(error, id)
	}
}

/**
 * Only what was sent, so that it goes over the row as it is when it's saved. The
 * access isn't in it: without a choice, a save says nothing about that. What
 * getPost showed may be derived, or changed by someone else since.
 */
function sentFields({ access: _shown, ...sent }: ClientPostUpdate['fields']) {
	return Object.fromEntries(
		Object.entries(sent).filter(([, value]) => value !== undefined),
	)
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

export async function linkedCourses(id: string) {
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

export class PostOwnerConflict extends Error {}

export class PostVersionConflict extends Error {
	constructor() {
		super('The post text has changed. Read it again with get_post or GET /api/posts before retrying.')
	}
}

export class PostStateConflict extends Error {
	constructor(
		readonly currentState: PostState,
		message = `This post is now ${currentState === 'draft' ? 'a draft' : currentState}. Your changes were not saved.`,
	) {
		super(message)
	}
}

function publicationFields(
	row: StoredResource,
	current: Post,
	sentVisibility: ClientPostUpdate['fields']['visibility'],
	action: PostAction,
	lastKnownState = current.fields.state,
	draftOnly = false,
	version?: string,
) {
	if (row.id !== current.id || row.type !== 'post') throw new Error('Post unavailable')
	if (row.createdById !== current.createdById) throw new PostOwnerConflict('Post unavailable')
	const stored = row.fields ?? {}
	if (row.deletedAt || stored.state === 'deleted')
		throw new PostStateConflict('deleted')
	if (version !== undefined && version !== postVersion(PostSchema.parse(row)))
		throw new PostVersionConflict()
	const storedState = PostStateSchema.parse(stored.state ?? 'draft')
	// Only publishing depends on what the caller saw. A save keeps the text
	// and the publication state we read under the lock.
	if (draftOnly && storedState !== 'draft') throw new PostStateConflict(storedState)
	if (action === 'publish' && storedState !== lastKnownState)
		throw new PostStateConflict(storedState)
	const visibility = sentVisibility ?? stored.visibility ?? 'public'
	const state = {
		save: storedState,
		publish: 'published',
		unpublish: 'draft',
		archive: 'archived',
	}[action]
	// Public timestamps disappear on archive or unpublish. Keep the first
	// publication on the stored row so a later publish retains its feed date.
	// Hundreds of older posts are out without a date. The feeds take the day the
	// row was made for those, so a correction must not date them today.
	const firstPublishedAt =
		firstPublication(stored) ??
		(wasPublic(stored) ? row.createdAt?.toISOString() : null) ??
		(state === 'published' ? new Date().toISOString() : null)
	const publishedAt = state === 'published' ? firstPublishedAt : null
	return {
		state,
		// A legacy private marker may be the only thing keeping a post hidden.
		// An ordinary title edit must not clear it.
		visibilityState:
			action === 'save' &&
			(sentVisibility === undefined || sentVisibility === current.fields.visibility)
				? (stored.visibilityState ?? visibility)
				: visibility,
		firstPublishedAt,
		publishedAt,
		published_at: publishedAt,
	}
}

/**
 * Retire the post in CourseBuilder or use the legacy Rails delete path.
 */
export async function deletePostFromDatabase(
	id: string,
	device?: DeviceDelete & { post: Post },
) {
	requirePublishingOpen()
	if (device && !usesCourseBuilderPosts()) throw new Error('CourseBuilder posts required')
	const post = device?.post ?? PostSchema.nullish().parse(await getPost(id))

	if (!post) {
		throw new Error(`Post with id ${id} not found.`)
	}

	if (usesCourseBuilderPosts()) {
		if (post.id !== id || post.type !== 'post')
			throw new Error('Post unavailable')
		await deleteCourseBuilderResource(
			id,
			'post',
			device && { ...device, ownerId: post.createdById },
		)
		return true
	}

	const pages = await pagesBeforeDelete(id)
	if (post.fields.eggheadLessonId) {
		await endEggheadLesson(post.fields.eggheadLessonId)
	} else if (post.fields.eggheadPlaylistId) {
		await endEggheadPlaylist(post.fields.eggheadPlaylistId)
	}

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
	try {
		await removePostFromTypeSense(post)
	} catch (error) {
		// The post is gone. An error here would say it isn't.
		console.error(`Post ${id} deleted, but not taken out of search`, error)
	}

	return true
}

type DeviceDelete = {
	audit: ContentAudit
	wasDeleted: boolean
	reportAccess?: (changes: LessonAccessChange[]) => void
}

// Keep the outline and tags available for recovery. The retained edges also
// let search rebuild lesson paths after the parent stops being visible.
export async function deleteCourseBuilderResource(
	id: string,
	type: 'post' | 'section',
	device?: DeviceDelete & { ownerId: string },
) {
	requireStagedIndex()
	const { row, changes } = await db.transaction(async (tx) => {
		const [resource] = await tx
			.select()
			.from(contentResource)
			.where(
				and(
					eq(contentResource.id, id),
					eq(contentResource.type, type),
					device ? undefined : isNull(contentResource.deletedAt),
				),
			)
			.for('update')
		if (!resource) throw new Error('Resource unavailable')
		if (device && resource.createdById !== device.ownerId)
			throw new PostOwnerConflict('Post unavailable')
		// A second authorized delete still finishes the index and page refresh.
		if (resource.deletedAt || (device && resource.fields?.state === 'deleted')) return { row: resource }
		if (device?.wasDeleted)
			throw new PostStateConflict(
				PostStateSchema.parse(resource.fields?.state ?? 'draft'),
				'This post was restored. It was not deleted.',
			)
		const compare = device?.reportAccess && resource.fields?.postType === 'course'
			? await trackCoursePublication(tx, id)
			: undefined
		await tx
			.update(contentResource)
			.set({
				deletedAt: new Date(),
				fields: {
					...resource.fields,
					state: 'deleted',
					...recordPostWrite(resource.fields, device?.audit),
				},
			})
			.where(eq(contentResource.id, id))
		return { row: resource, changes: compare && (await compare()).changes }
	})
	if (changes) device?.reportAccess?.(changes)
	try {
		invalidatePosts([id])
		refreshWeb([id])
		let courses: Awaited<ReturnType<typeof linkedCourses>> = new Map()
		await eachInTurn([
			// Before search, which can take long for many lessons: the courses' pages must
			// not keep showing it when the rest is cut off.
			async () => {
				courses = await linkedCourses(id)
				if (courses.size) invalidatePosts(courses.keys())
			},
			async () => {
				if (type === 'post') await refreshPostInTypeSense(id)
			},
			async () => {
				if (type === 'section' || row.fields?.postType === 'course')
					await refreshCourseChildren(id)
			},
			() =>
				eachInTurn(
					[...courses.values()]
						.filter((course) => course.type === 'post')
						.map((course) => () => refreshPostInTypeSense(course.id)),
				),
		])
	} catch (error) {
		if (!device) throw error
		throw new PostUpdateIncomplete(error, id, 'delete')
	}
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
