import 'server-only'

import { isDeepStrictEqual } from 'node:util'
import { isListedResource } from '@egghead/core/publication'
import { EGGHEAD_TYPESENSE_COLLECTION_SCHEMA } from '@egghead/core/typesense-schema'
import { db } from '@/db'
import {
	contentContributions,
	contentResource,
	contentResourceResource,
	contentResourceTag,
} from '@/db/schema'
import { and, asc, eq, isNull } from 'drizzle-orm'
import * as z from 'zod'
import {
	instructorMatchKey,
	normalizeInstructorDisplayName,
} from '@egghead/core/instructor-encoding'
import { getEggheadResource, getEggheadUserProfile } from '@/lib/egghead'
import { Post, PostAction } from '@/lib/posts'
import { activeCredits, teacherCredits } from '@/lib/posts/credits'
import { getCoursesForPost } from '@/lib/posts/read'
import { siteAccess } from '@/lib/posts/site-access'

import { createTypesenseClient, getTypesenseCollectionName } from './client'
import {
	entriesFilter,
	kindOf,
	oldEntry,
	type Placed,
	removeOldEntries,
	writeOldEntry,
} from './old-entries'
import {
	TypesenseInstructorSchema,
	SearchPostFields,
	TypesensePostSchema,
	type TypesensePost,
} from './types'

/**
 * Upsert a post to TypeSense or delete it if not indexable
 * @param post - The post to index
 * @param action - The action being performed (publish, save, etc.)
 */
export async function upsertPostToTypeSense(post: Post, action: PostAction) {
	if (usesCourseBuilderIndex()) {
		// Its lessons too when the course itself didn't get in everywhere.
		await eachInTurn([
			() => refreshPostInTypeSense(post.id),
			...(post.fields.postType === 'course'
				? [() => refreshCourseChildren(post.id)]
				: []),
		])
		return
	}
	requireIndexOpen()
	const client = createTypesenseClient()
	const collectionName = getTypesenseCollectionName()

	const shouldIndex =
		post.fields.state === 'published' && post.fields.visibility === 'public'

	if (!shouldIndex) {
		await removePostFromTypeSense(post)
	} else {
		// eggheadResource is either a lesson or a playlist
		const eggheadResource = await getEggheadResource(post)
		const primaryTagDbRow = post?.tags?.find(
			(tagRow) => post?.fields?.primaryTagId === tagRow.tagId,
		)
		const postGuid = post.id.split('_').pop()
		// typesense expects playlist for courses
		const postType =
			post.fields.postType === 'course' ? 'playlist' : post.fields.postType

		const courses = await getCoursesForPost(post.id)

		const resourceId = eggheadResource ? String(eggheadResource.id) : postGuid
		const teacher = await teacherOf(post, resourceId)

		const resource = TypesensePostSchema.safeParse({
			id: resourceId,
			externalId: postGuid,
			title: post.fields.title,
			slug: post.fields.slug,
			summary: post.fields.description,
			description: post.fields.body,
			name: post.fields.title,
			path: `/${post.fields.slug}`,
			type: postType,
			// Search says "Free" by this one. `getPost` answers what applies on
			// egghead.io. As before on the old site, articles don't have it.
			...(eggheadResource && { access_state: post.fields.access }),
			image: post.fields.image || post.tags?.[0]?.tag?.fields?.image_url || '',
			_tags: post.tags?.map(({ tag }) => tag.fields?.name),
			...(primaryTagDbRow && {
				primary_tag: primaryTagDbRow.tag,
				...(primaryTagDbRow.tag.fields?.image_url && {
					primary_tag_image_url: primaryTagDbRow.tag.fields.image_url,
				}),
			}),
			...(eggheadResource?.published_at && {
				published_at_timestamp: eggheadResource.published_at
					? new Date(eggheadResource.published_at).getTime()
					: null,
			}),
			...(post.fields.postType === 'article' &&
				post?.createdAt && {
					published_at_timestamp: new Date(post?.createdAt).getTime(),
				}),
			belongs_to_resource:
				courses.length > 0 ? courses[0]?.eggheadPlaylistId : null,
			belongs_to_resource_title:
				courses.length > 0 ? courses[0]?.courseTitle : '',
			belongs_to_resource_slug:
				courses.length > 0 ? courses[0]?.courseSlug : '',
			...(courses.length > 0 && {
				resources: courses.map((course) => ({
					id: course.courseId,
					title: course.courseTitle,
					slug: course.courseSlug,
					eggheadPlaylistId: course.eggheadPlaylistId,
				})),
			}),
		})

		if (!resource.success) {
			console.error(resource.error)
			throw new Error('Failed to parse lesson post for TypesensePostSchema')
		}

		try {
			// Check if collection exists first
			try {
				await client.collections(collectionName).retrieve()
			} catch (collectionError) {
				if (isMissing(collectionError)) {
					console.error(
						`Typesense collection '${collectionName}' not found. Skipping index operation.`,
					)
					return // Exit early if collection doesn't exist
				}
				// For other errors, proceed and let the main operation try
			}

			await client
				.collections(collectionName)
				.documents()
				.upsert({
					...resource.data,
					...teacher,
					...(action === 'publish' && {
						published_at_timestamp: post.updatedAt?.getTime() ?? Date.now(),
					}),
					updated_at_timestamp: post.updatedAt?.getTime() ?? Date.now(),
				})
			// Only now, so that the post is never missing from search.
			await removeEntries(post, resourceId)
		} catch (error) {
			console.error('Error upserting post to Typesense index:', error)

			// Check specific error codes
			if (
				isMissing(error) ||
				(error instanceof Error && error.message.includes('404'))
			) {
				console.error(
					'404 Not Found error. This may indicate the Typesense collection does not exist or is misconfigured.',
				)
			}

			// Still continue execution rather than failing the whole process
		}
	}
}

/** What an entry says about its teacher, as it is: the import wrote more than we do. */
const EntryTeacher = z.object({
	id: z.string(),
	instructor_name: z.string().nullish(),
	instructor: z.unknown().optional(),
})

/** Undefined when the post isn't in search. Fails when that can't be read. */
async function teacherInSearch(post: Post, id?: string) {
	const { hits = [] } = await createTypesenseClient()
		.collections(getTypesenseCollectionName())
		.documents()
		.search({ q: '*', filter_by: entriesFilter(post) })
	const entries = hits.map(({ document }) => EntryTeacher.parse(document))
	const entry =
		entries.find((found) => found.id === id && found.instructor_name) ??
		entries.find((found) => found.instructor_name) ??
		entries[0]
	return (
		entry && {
			instructor_name: entry.instructor_name,
			instructor: entry.instructor,
		}
	)
}

async function railsTeacher(userId: string) {
	const user = await getEggheadUserProfile(userId)
	return {
		instructor_name: user.instructor?.full_name ?? undefined,
		instructor: TypesenseInstructorSchema.parse({
			id: user.id,
			name: user.full_name,
			first_name: user.instructor?.first_name,
			last_name: user.instructor?.last_name,
			url: user.instructor?.website,
			avatar_url: user.instructor?.avatar_url,
		}),
	}
}

/**
 * The teacher to write into search. Whoever is recorded as such, else the one who
 * is there already. The post's owner is only the last resort: an import made many
 * posts, and it didn't teach them.
 */
async function teacherOf(post: Post, entryId?: string) {
	const recorded = teacherCredits(
		await db.query.contentContributions.findMany({
			where: and(eq(contentContributions.contentId, post.id), activeCredits()),
			with: {
				contributionType: { columns: { slug: true } },
				user: { columns: { name: true } },
			},
		}),
		post.createdById,
	)
	const known = await teacherInSearch(post, entryId)
	const inSearch = known?.instructor_name && instructorMatchKey(known.instructor_name)
	const isInSearch = (credit: (typeof recorded)[number]) =>
		Boolean(credit.user?.name && instructorMatchKey(credit.user.name) === inSearch)

	const [first] = recorded
	if (!first) return known ?? railsTeacher(post.createdById)
	// Several, and none of them owns the post: the order of the ids says nothing
	// about who leads it. Search may know.
	const teacher =
		first.userId === post.createdById
			? first
			: (recorded.find(isInSearch) ?? first)
	try {
		const found = await railsTeacher(teacher.userId)
		if (found.instructor_name) return found
	} catch (error) {
		console.error(`Teacher of post ${post.id} not read from egghead.io`, error)
	}
	// Never someone else than the record says. The site shows this name too.
	if (known && isInSearch(teacher)) return known
	const name =
		teacher.user?.name && normalizeInstructorDisplayName(teacher.user.name)
	if (name) return { instructor_name: name, instructor: { name } }
	if (!known) throw new Error(`Post ${post.id} has a teacher without a name`)
	console.error(
		`Post ${post.id}: the recorded teacher ${teacher.userId} has no name, search keeps ${known.instructor_name ? `"${known.instructor_name}"` : 'naming nobody'}`,
	)
	return known
}

/** Takes a post's entries out, but not `kept`. An index that is down is no reason to fail. */
async function removeEntries(post: Post, kept?: string) {
	const filter_by = entriesFilter(post, kept)
	if (!filter_by) return
	try {
		await createTypesenseClient()
			.collections(getTypesenseCollectionName())
			.documents()
			.delete({ filter_by })
	} catch (error) {
		console.error('Error deleting post from Typesense index:', error)
	}
}

/** Takes a post out of search, also when its row is gone. */
export async function removePostFromTypeSense(post: Post) {
	if (usesCourseBuilderIndex()) return refreshPostInTypeSense(post.id, post)
	requireIndexOpen()
	await removeEntries(post)
}

export async function updatePostInTypeSense(
	id: string,
	attributes: Partial<TypesensePost>,
) {
	if (usesCourseBuilderIndex()) {
		// The old playlist action only knows the numeric lesson ID. Never
		// patch that key. Refresh the linked children from the stored edges.
		const parentId = attributes.resources?.[0]?.id
		if (!parentId) throw new Error('Missing CourseBuilder parent ID')
		return refreshCourseChildren(parentId)
	}
	requireIndexOpen()
	const client = createTypesenseClient()
	const name = process.env.TYPESENSE_COLLECTION_NAME
	if (!name) throw new Error('Missing Typesense collection name')
	return client.collections(name).documents(id).update(attributes)
}

const usesCourseBuilderIndex = () => process.env.BUILDER_CB_INDEX === 'true'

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

type Resource = typeof contentResource.$inferSelect

/** Whether search may lead to it. The same rule as egghead.io's lists. */
function publicResource(
	row: Pick<Resource, 'deletedAt' | 'fields'> | null | undefined,
) {
	return row && !row.deletedAt && isListedResource(row.fields ?? {})
}

async function parentCourses(id: string) {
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
	// Match web's direct and section-based route selection, including ties.
	const courses = edges
		.flatMap((edge) => {
			const parent = edge.resourceOf
			if (!parent || parent.deletedAt) return []
			if (parent.type !== 'section') return [edge]
			// Sections commonly have no independent publication metadata.
			return isListedResource(parent.fields ?? {}) ? parent.resourceOf : []
		})
		.flatMap(({ resourceOf: parent, position }) => {
			if (
				!publicResource(parent) ||
				(parent.type !== 'course' && parent.fields?.postType !== 'course')
			)
				return []
			const slug = parent.fields?.slug
			if (typeof slug !== 'string' || !slug) return []
			return [
				{
					position,
					created: parent.createdAt?.getTime() ?? 0,
					resource: {
						id: parent.id,
						type: 'course',
						path: `/${slug}`,
						slug,
						title:
							typeof parent.fields?.title === 'string'
								? parent.fields.title
								: slug,
						eggheadPlaylistId: parent.fields?.eggheadPlaylistId,
					},
				},
			]
		})
	courses.sort(
		(a, b) =>
			a.position - b.position ||
			b.created - a.created ||
			a.resource.id.localeCompare(b.resource.id),
	)
	return [
		...new Map(courses.map(({ resource }) => [resource.id, resource])).values(),
	]
}

/**
 * The row with what search says about it. Avoid getPost's version initialization
 * and its stripping of publication and access metadata. Only select the public
 * name from the creator.
 */
async function searchRow(id: string) {
	return db.query.contentResource.findFirst({
		where: eq(contentResource.id, id),
		with: {
			createdBy: { columns: { name: true } },
			contributions: {
				where: activeCredits(),
				with: {
					contributionType: { columns: { slug: true } },
					user: { columns: { name: true } },
				},
			},
			tags: { with: { tag: true }, orderBy: asc(contentResourceTag.position) },
		},
	})
}

async function searchDocument(id: string) {
	const row = await searchRow(id)
	if (!row || !publicResource(row)) return null
	if (row.id !== id || row.type !== 'post')
		throw new Error('Invalid post identity')
	const fields = SearchPostFields.parse(row.fields)
	const { postType: type, slug, title } = fields
	const parentResources = type === 'lesson' ? await parentCourses(id) : []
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
		const row = await searchRow(id)
		if (!row || !publicResource(row)) return { row, next: null }
		const lesson = kindOf(row.fields) === 'lesson'
		const [courses, access, children] = await Promise.all([
			lesson ? parentCourses(id) : [],
			siteAccess([row]),
			lesson ? childrenOf(id) : [],
		])
		const video = children.find(
			({ resource }) => resource?.type === 'videoResource' && !resource.deletedAt,
		)?.resource
		const duration = video?.fields?.duration
		const entry = await oldEntry(row, {
			access: access.get(id),
			courses,
			duration: typeof duration === 'number' ? duration : undefined,
		})
		return { row, next: { entry, write: () => writeOldEntry(row, entry) } }
	},
	// By its numbers, so from the row, also when that is deleted. An imported row has
	// none, and its entry isn't ours to touch.
	remove: async (id, gone) => {
		const row =
			(await db.query.contentResource.findFirst({
				where: eq(contentResource.id, id),
				columns: { id: true, type: true, fields: true },
			})) ?? gone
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
	if (!usesCourseBuilderIndex()) return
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

/** One that fails doesn't keep the others from their turn. The first failure is thrown. */
async function eachInTurn(steps: (() => Promise<unknown>)[]) {
	const failures: { error: unknown }[] = []
	for (const step of steps) {
		try {
			await step()
		} catch (error) {
			failures.push({ error })
		}
	}
	const [first] = failures
	if (first) throw first.error
}

/** After course or section edits, rebuild canonical lesson paths by CB ID. */
export async function refreshCourseChildren(parentId: string) {
	if (!usesCourseBuilderIndex()) return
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
				resource?.type === 'post' && resource.fields?.postType === 'lesson'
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
