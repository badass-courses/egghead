import 'server-only'

import { revalidateTag } from 'next/cache'
import { db } from '@/db'
import {
	contentResource,
	contentResourceResource,
	contentResourceTag as contentResourceTagTable,
	tag,
} from '@/db/schema'
import {
	Post,
	PostAccess,
	PostAction,
	PostSchema,
	PostState,
	PostStateSchema,
	postVersion,
	updatePostSlug,
	firstPublication,
	wasPublic,
} from '@/lib/posts'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { EggheadTag } from '../tags'
import {
	refreshCourseChildren,
	refreshPostInTypeSense,
	upsertPostToTypeSense,
} from '../typesense/post'
import type { ClientPostUpdate } from './client-update'
import type { ContentAudit } from '@egghead/core/content'
import { recordPostWrite } from './post-audit'
import { getPost } from './read'
import { refreshWeb } from './refresh-web'
import { savePostFields } from './save-fields'
import { accessMarks, trackCoursePublication, type LessonAccessChange } from './site-access'
import { eachInTurn } from '../utils/each-in-turn'

// Device routes and content tools check permissions before calling these writers.
function requirePublishingOpen() {
	if (process.env.BUILDER_PUBLISHING_PAUSED === 'true')
		throw new Error('Publishing paused')
}

export function requireIndexOpen() {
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
	requireIndexOpen()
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
	return replaceCourseBuilderTags(postId, [...new Set(tags.map(({ id }) => id))])
}

/** Commit the post before refreshing its page and search entry. */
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
	const {
		currentPost = await getPost(input.postUpdate.id, { initializeVersion: false }),
		chosenAccess,
		lastKnownState,
		action = 'save',
		updatedById,
	} = input

	if (!currentPost) {
		throw new Error(`Post with id ${input.postUpdate.id} not found.`)
	}

	const sent = input.postUpdate.fields
	if (!sent.title && (!input.device || input.device.titleSupplied)) {
		throw new Error('Title is required')
	}
	requireIndexOpen()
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
			...(chosenAccess && accessMarks(chosenAccess)),
		},
		{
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
		},
	)

	if (changes) input.device?.reportAccess?.(changes)
	return finishCourseBuilderUpdate(currentPost, !!input.device)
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

async function finishCourseBuilderUpdate(current: Post, device: boolean) {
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
		await upsertPostToTypeSense(post)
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
	// Some older posts are out without a date. The feeds take the day the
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

export async function deletePostFromDatabase(
	id: string,
	device?: DeviceDelete & { post: Post },
) {
	requirePublishingOpen()
	const post = device?.post ?? PostSchema.nullish().parse(await getPost(id))

	if (!post) {
		throw new Error(`Post with id ${id} not found.`)
	}

	if (post.id !== id || post.type !== 'post')
		throw new Error('Post unavailable')
	await deleteCourseBuilderResource(
		id,
		'post',
		device && { ...device, ownerId: post.createdById },
	)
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
	requireIndexOpen()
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
