import 'server-only'

import { isDeepStrictEqual } from 'node:util'
import { EGGHEAD_TYPESENSE_COLLECTION_SCHEMA } from '@egghead/core/typesense-schema'
import { db } from '@/db'
import {
	contentResource,
	contentResourceResource,
} from '@/db/schema'
import { and, eq, isNull } from 'drizzle-orm'
import {
	instructorMatchKey,
	normalizeInstructorDisplayName,
} from '@egghead/core/instructor-encoding'
import type { Post } from '@/lib/posts'
import { teacherCredits } from '@/lib/posts/credits'
import { eachInTurn } from '@/lib/utils/each-in-turn'

import { createTypesenseClient, getTypesenseCollectionName } from './client'
import {
	kindOf,
	oldEntry,
	type Placed,
	removeOldEntries,
	writeOldEntry,
} from './old-entries'
import {
	parentCourses,
	publicResource,
	searchContexts,
	searchRows,
} from './search-rows'
import { SearchPostFields } from './types'

// Re-read the stored state in case another save has already changed it.
export async function upsertPostToTypeSense(post: Post) {
	// Its lessons too when the course itself didn't get in everywhere.
	await eachInTurn([
		() => refreshPostInTypeSense(post.id),
		...(post.fields.postType === 'course'
			? [() => refreshCourseChildren(post.id)]
			: []),
	])
}

function requireIndexOpen() {
	if (process.env.BUILDER_INDEX_PAUSED === 'true')
		throw new Error('Post indexing paused')
}

function isMissing(error: unknown) {
	return (
		error instanceof Object && 'httpStatus' in error && error.httpStatus === 404
	)
}

async function stagedCollection() {
	requireIndexOpen()
	const name = process.env.BUILDER_TYPESENSE_STAGED_COLLECTION?.trim()
	if (
		!name ||
		!/^[a-zA-Z0-9_-]+$/.test(name) ||
		[
			'lessons',
			'content_production',
			getTypesenseCollectionName().trim(),
		].includes(name)
	) {
		throw new Error('Configure a separate BUILDER_TYPESENSE_STAGED_COLLECTION')
	}
	const collection = createTypesenseClient().collections(name)
	const schema = await collection.retrieve()
	const expected = EGGHEAD_TYPESENSE_COLLECTION_SCHEMA
	const fields = new Map(schema.fields?.map((field) => [field.name, field]))
	// Refuse aliases and schemas that cannot support the learner queries.
	if (
		schema.name !== name ||
		!schema.enable_nested_fields ||
		schema.default_sorting_field !== expected.default_sorting_field ||
		!expected.fields.every((required) => {
			const field = fields.get(required.name)
			// Typesense reserves id and can omit it from retrieved schemas.
			if (!field) return required.name === 'id'
			return (
				field.type === required.type &&
				field.index !== false &&
				(field.optional ?? false) === (required.optional ?? false) &&
				(field.facet ?? false) === (required.facet ?? false) &&
				(required.sort === undefined || field.sort === required.sort)
			)
		})
	) {
		throw new Error('Incompatible staged Typesense collection')
	}
	return collection
}

async function searchDocument(id: string) {
	const [row] = await searchRows([id])
	if (!row || !publicResource(row)) return null
	if (row.id !== id || row.type !== 'post')
		throw new Error('Invalid post identity')
	const fields = SearchPostFields.parse(row.fields)
	const { postType: type, slug, title } = fields
	const parentResources = type === 'lesson' ? ((await parentCourses([id])).get(id) ?? []) : []
	const courseLinked = parentResources.length > 0
	const prefix =
		type === 'podcast' && fields.contentResourceKind !== 'podcast-show'
			? fields.podcastShowSlug
			: parentResources[0]?.slug
	const path = prefix ? `/${prefix}/${slug}` : `/${slug}`
	const legacyPaths = {
		course: [`/courses/${slug}`],
		lesson: [`/lessons/${slug}`, `/lessons/${slug}/embed`],
		article: [`/blog/${slug}`],
		podcast: [`/podcasts/${slug}`],
	}
	const credits = teacherCredits(row.contributions, row.createdById)
	const names = credits.length
		? credits.map((credit) => credit.user?.name)
		: [row.createdBy?.name]
	const instructors = new Map<string, string>()
	for (const value of names) {
		if (!value) continue
		const name = normalizeInstructorDisplayName(value)
		if (name) instructors.set(instructorMatchKey(name), name)
	}
	const tags = row.tags.flatMap(({ tag }) =>
		!tag?.deletedAt && typeof tag?.fields?.name === 'string'
			? [tag.fields.name]
			: [],
	)
	const pro = fields.isProContent ?? fields.is_pro_content
	const freeForever =
		type === 'lesson'
			? pro != null
				? !pro
				: (fields.freeAccess ??
					fields.free_forever ??
					(fields.access
						? fields.access === 'free'
						: (fields.freeForever ?? false)))
			: (fields.freeForever ?? false)
	return {
		id,
		type,
		slug,
		title,
		path,
		canonicalPath: path,
		legacyPaths: legacyPaths[type],
		state: 'published',
		visibility: 'public',
		body: fields.body ?? '',
		summary: fields.summary ?? fields.description ?? '',
		description: fields.description ?? fields.summary ?? '',
		instructorNames: [...instructors.values()],
		instructorKeys: [...instructors.keys()],
		_tags: tags,
		primaryTagId: fields.primaryTagId,
		parentResources,
		courseLinked,
		freeForever,
		isProContent:
			(type === 'course' || courseLinked || (type === 'lesson' && pro === true)) &&
			!freeForever &&
			(pro ?? fields.access === 'pro'),
		created_at_timestamp: row.createdAt?.getTime() ?? 0,
		updated_at_timestamp: row.updatedAt?.getTime() ?? 0,
		published_at_timestamp: (
			fields.publishedAt ?? fields.published_at
		)?.getTime(),
		eggheadLessonId: fields.eggheadLessonId,
		eggheadPlaylistId: fields.eggheadPlaylistId,
	}
}

async function isPublicPost(id: string) {
	const row = await db.query.contentResource.findFirst({
		where: eq(contentResource.id, id),
		columns: { id: true, type: true, deletedAt: true, fields: true },
	})
	return row?.id === id && row.type === 'post' && publicResource(row)
}

async function removePost(
	collection: Awaited<ReturnType<typeof stagedCollection>>,
	id: string,
) {
	try {
		await collection.documents(id).delete()
	} catch (error) {
		// Only a missing document is idempotent. A lost collection is a failure.
		if (!isMissing(error)) throw error
		await collection.retrieve()
	}
}

type PostRow = Placed & { type: string }

/** One of the indexes a post is in. */
type Index = {
	/** The row as it is now, and what belongs in the index for it: null for nothing. */
	prepare: (id: string) => Promise<{
		row?: PostRow
		next: { entry: object; write: () => Promise<unknown> } | null
	}>
	/** `gone` is what the post was, for when its row can't say that any more. */
	remove: (id: string, gone?: PostRow) => Promise<unknown>
}

/** The new collection, once there is one. */
async function stagedIndex(): Promise<Index> {
	const collection = await stagedCollection()
	return {
		prepare: async (id) => {
			const entry = await searchDocument(id)
			return {
				next: entry && { entry, write: () => collection.documents().upsert(entry) },
			}
		},
		remove: (id) => removePost(collection, id),
	}
}

/** The index the old site left. egghead.io still searches it. */
const oldIndex: Index = {
	prepare: async (id) => {
		const [row] = await searchRows([id])
		if (!row || !publicResource(row)) return { row, next: null }
		const context = await searchContexts([row])
		const entry = await oldEntry(row, context(id))
		return { row, next: { entry, write: () => writeOldEntry(row, entry) } }
	},
	// By its numbers, so from the row, also when that is deleted. An imported row has
	// none, and its entry isn't ours to touch.
	remove: async (id, gone) => {
		let row = gone
		try {
			row =
				(await db.query.contentResource.findFirst({
					where: eq(contentResource.id, id),
					columns: { id: true, type: true, fields: true },
				})) ?? gone
		} catch (error) {
			// What it was says enough to take it out. A write that landed late mustn't
			// stay because the database is down.
			if (!gone) throw error
		}
		if (!row || row.type === 'post') await removeOldEntries(row ?? { id, fields: null })
	},
}

/**
 * Both, so that neither gets older when search moves from one to the other. One
 * that fails doesn't keep the other from its turn, and the caller hears of it.
 */
async function refreshIndexes(id: string, gone?: PostRow) {
	requireIndexOpen()
	const staged = process.env.BUILDER_TYPESENSE_STAGED_COLLECTION?.trim()
	const results = await Promise.allSettled([
		refreshCurrentPost(id, async () => oldIndex, gone),
		...(staged ? [refreshCurrentPost(id, stagedIndex, gone)] : []),
	])
	const failed = results.flatMap((result, i) =>
		result.status === 'rejected'
			? [{ index: i ? 'staged' : 'old', reason: result.reason }]
			: [],
	)
	const [first] = failed
	if (!first) return
	console.error(
		JSON.stringify({
			event: 'builder_index_refresh_failed',
			resourceId: id,
			indexes: failed.map(({ index }) => index),
		}),
	)
	throw first.reason
}

/** As they go over the wire. What comes back can have its keys in another order. */
const sameEntry = (one: object, other: object) =>
	isDeepStrictEqual(JSON.parse(JSON.stringify(one)), JSON.parse(JSON.stringify(other)))

async function refreshCurrentPost(
	id: string,
	open: () => Promise<Index>,
	gone?: PostRow,
	retries = 1,
): Promise<void> {
	const index = await open()
	let { row = gone, next } = await index.prepare(id)

	async function removeAndRecheck() {
		await index.remove(id, row)
		// Another worker may have published while our delete was in flight.
		// Rebuild from the latest row without queuing behind this refresh.
		if (!(await isPublicPost(id))) return
		if (retries === 0)
			throw new Error('Post changed again during search refresh')
		await refreshCurrentPost(id, open, row, retries - 1)
	}

	// Remove the hit if we can no longer confirm public visibility.
	async function staysPublic() {
		const visible = await isPublicPost(id).catch(async (error: unknown) => {
			await removeAndRecheck()
			throw error
		})
		if (!visible) await removeAndRecheck()
		return visible
	}

	// Parent lookups can overlap an unpublish in another worker.
	if (!next || !(await isPublicPost(id))) return removeAndRecheck()

	for (let rewrites = 2; ; rewrites--) {
		try {
			await next.write()
		} catch (error) {
			// A timed-out write may have landed. Verify even on failure.
			await staysPublic()
			throw error
		}
		if (!(await staysPublic())) return
		// Another worker may have saved since we read. If ours landed last, search would
		// keep what the post was before, say "Free" on a lesson for members.
		const now = await index.prepare(id)
		row = now.row ?? row
		if (!now.next) return removeAndRecheck()
		if (sameEntry(next.entry, now.next.entry)) return
		if (rewrites === 0)
			throw new Error('Post changed again during search refresh')
		next = now.next
	}
}

const refreshes = new Map<string, Promise<void>>()

/** Serialize reads and writes per CB ID in this worker, including deletes. */
export async function refreshPostInTypeSense(id: string, gone?: PostRow) {
	const previous = refreshes.get(id) ?? Promise.resolve()
	// A failed refresh still reports to its caller without blocking a replay.
	const run = () => refreshIndexes(id, gone)
	const current = previous.then(run, run)
	refreshes.set(id, current)
	try {
		await current
	} finally {
		if (refreshes.get(id) === current) refreshes.delete(id)
	}
}

async function childrenOf(parentId: string) {
	return db.query.contentResourceResource.findMany({
		where: and(
			eq(contentResourceResource.resourceOfId, parentId),
			isNull(contentResourceResource.deletedAt),
		),
		with: { resource: true },
	})
}

/** After course or section edits, rebuild canonical lesson paths by CB ID. */
export async function refreshCourseChildren(parentId: string) {
	try {
		requireIndexOpen()
		const edges = await childrenOf(parentId)
		const children = [...edges]
		for (const { resource } of edges) {
			if (resource?.type === 'section')
				children.push(...(await childrenOf(resource.id)))
		}
		const ids = new Set(
			children.flatMap(({ resource }) =>
				resource?.type === 'post' && kindOf(resource.fields) === 'lesson'
					? [resource.id]
					: [],
			),
		)
		await eachInTurn([...ids].map((id) => () => refreshPostInTypeSense(id)))
	} catch (error) {
		console.error(
			JSON.stringify({
				event: 'builder_course_refresh_failed',
				resourceId: parentId,
			}),
		)
		throw error
	}
}
