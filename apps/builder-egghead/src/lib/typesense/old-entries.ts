import 'server-only'

import { db } from '@/db'
import { contentContributions } from '@/db/schema'
import { activeCredits, teacherCredits } from '@/lib/posts/credits'
import type { PostAccess } from '@/lib/posts/types'
import { EggheadTagFieldsSchema, EggheadTagSchema } from '@/lib/tags'
import {
	instructorMatchKey,
	normalizeInstructorDisplayName,
} from '@egghead/core/instructor-encoding'
import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'

import { createTypesenseClient, getTypesenseCollectionName } from './client'

/** What says where a post can be: its id and its numbers from Rails. */
export type Placed = {
	id: string
	fields: {
		postType?: unknown
		eggheadLessonId?: unknown
		eggheadPlaylistId?: unknown
	} | null
}

/** Entries to look for. Every one that is here must fit. */
export type Wanted = { ids?: string[]; kinds?: string[]; slugs?: string[] }

/** The last part of a post's id. It's the end of its first address too. */
const ownId = (id: string) => id.split('_').pop() ?? id

/** Rails numbered everything, so an own id of digits only can be somebody else's. */
const looksNumbered = (id: string) => /^\d+$/.test(ownId(id))

/**
 * The old site had none of these under a bare number, so one of digits is a post's own
 * id. Except for a podcast of ours, which is under its lesson's number.
 */
const OWN_KINDS = ['article', 'campaign', 'case-study', 'podcast', 'post', 'success-story']
const KINDS = [...OWN_KINDS, 'lesson', 'playlist', 'talk', 'tip']

/**
 * Where a post can be in the old index: by its number from Rails, also under the
 * old site's names like `lesson_10`, or by its own id.
 *
 * Its kind can be changed, and its numbers stay. So this goes by what the post
 * has, not by what it is now.
 *
 * The old site numbered lessons (talks among them), playlists, podcasts and series
 * each from 1, so one number can stand for any of them. An id of our own can be
 * all digits too. The kinds keep to our own entries.
 */
export function searchEntries({ id, fields }: Placed): Wanted[] {
	const numbered = (key: unknown, kinds: string[]) =>
		key
			? [{ kinds, ids: [`${key}`, ...kinds.map((kind) => `${kind}_${key}`)] }]
			: []
	return [
		...numbered(fields?.eggheadLessonId, ['lesson', 'talk', 'tip']),
		// One made in the builder is under its lesson's number. The old site's own are
		// all called `podcast_10`, and aren't it.
		...(fields?.eggheadLessonId
			? [{ kinds: ['podcast'], ids: [`${fields.eggheadLessonId}`] }]
			: []),
		...numbered(fields?.eggheadPlaylistId, ['playlist']),
		...(looksNumbered(id)
			? [
					{ kinds: OWN_KINDS, ids: [ownId(id)] },
					// Only digits as a whole: then nothing tells it from somebody's number.
					...(id === ownId(id) ? [] : [{ kinds: KINDS, ids: [id] }]),
				]
			: [{ kinds: KINDS, ids: [ownId(id)] }]),
	]
}

/** The filter for a post's entries, but not `kept`. */
export function entriesFilter(post: Placed, kept?: string) {
	return filterFor(
		searchEntries(post)
			.map(({ kinds, ids = [] }) => ({ kinds, ids: ids.filter((id) => id !== kept) }))
			.filter(({ ids }) => ids.length),
	)
}

const oneOf = (field: string, values?: string[]) =>
	values ? [`${field}:=[${values.map((value) => `\`${value}\``).join(', ')}]`] : []

export const filterFor = (wanted: Wanted[]) =>
	wanted
		.map(({ ids, kinds, slugs }) => {
			const parts = [
				...oneOf('id', ids),
				...oneOf('slug', slugs),
				...(kinds ? [`type:=[${kinds.join(', ')}]`] : []),
			]
			return parts.length > 1 ? `(${parts.join(' && ')})` : parts.join('')
		})
		.join(' || ')

/**
 * The id to write under. Its number from Rails if it has one of its kind, so that a
 * save finds the entry it had, else its own. A write goes by the id alone, so where
 * somebody else's entry is, it's the next one that `searchEntries` finds again.
 */
async function entryId(post: Placed, type: string, ours: Known[], entriesOf: EntriesOf) {
	const places = searchEntries(post)
		.filter(({ kinds }) => kinds?.includes(type))
		.flatMap(({ ids = [] }) => ids)
	for (const id of places) {
		if (ours.some((entry) => entry.id === id)) return id
		if (!(await entriesOf([{ ids: [id] }])).length) return id
	}
	throw new Error(`No free place in search for post ${post.id} of type ${type}`)
}

const oldIndex = () => createTypesenseClient().collections(getTypesenseCollectionName())

/**
 * What a save keeps of the entry that is there. The import wrote more than we know.
 * An odd value is as good as none: it must not keep a post, or another one, from
 * being saved.
 */
export const KnownEntry = z.object({
	id: z.string(),
	slug: z.string().nullish().catch(undefined),
	path: z.string().nullish().catch(undefined),
	duration: z.number().nullish().catch(undefined),
	published_at_timestamp: z.number().nullish().catch(undefined),
	instructor_name: z.string().nullish().catch(undefined),
	instructor: z.unknown().optional(),
})
type Known = z.infer<typeof KnownEntry>

/** Asks the index, or a copy of it. */
export type EntriesOf = (wanted: Wanted[]) => Promise<Known[]>

const askIndex: EntriesOf = async (wanted) => {
	const { hits = [] } = await oldIndex()
		.documents()
		.search({ q: '*', filter_by: filterFor(wanted), per_page: 50 })
	return hits.map(({ document }) => KnownEntry.parse(document))
}

/** The old site wrote seconds. Together with our time of the save they'd read as 1970. */
const inMilliseconds = (time: number) => (time < 1e11 ? time * 1000 : time)

export type Post = Placed & {
	createdById: string
	createdAt: Date | null
	updatedAt: Date | null
	createdBy: { name: string | null } | null
	contributions: {
		id: string
		userId: string
		contributionType: { slug: string | null } | null
		user: { name: string | null } | null
	}[]
	tags: { tagId: string; tag: { deletedAt?: Date | null; fields: Record<string, unknown> | null } | null }[]
}

/** What a post is. Without a mark it's a lesson, like in the editor. */
export const kindOf = (fields: Placed['fields']) =>
	typeof fields?.postType === 'string' && fields.postType ? fields.postType : 'lesson'

const EntryFields = z.object({
	title: z.string().min(1),
	slug: z.string().min(1),
	body: z.string().nullish().catch(undefined),
	description: z.string().nullish().catch(undefined),
	image: z.string().nullish().catch(undefined),
	primaryTagId: z.string().nullish().catch(undefined),
	podcastShowSlug: z.string().nullish().catch(undefined),
	publishedAt: z.coerce.date().nullish().catch(undefined),
	published_at: z.coerce.date().nullish().catch(undefined),
})

const textOf = (value: unknown) => (typeof value === 'string' ? value : '')
export const displayName = (name?: string | null) => (name ? normalizeInstructorDisplayName(name) : '')
const names = (entry: Known | undefined, name: string) =>
	!!name && instructorMatchKey(entry?.instructor_name ?? '') === instructorMatchKey(name)

/**
 * The picture and the feed's address of a teacher, from an entry of another post they
 * are recorded for. A name alone proves nothing: two people can share one.
 */
async function teacherElsewhere(userId: string, name: string, entriesOf: EntriesOf) {
	const credits = await db.query.contentContributions.findMany({
		where: and(eq(contentContributions.userId, userId), activeCredits()),
		with: {
			contributionType: { columns: { slug: true } },
			content: { columns: { fields: true } },
		},
		orderBy: desc(contentContributions.createdAt),
		limit: 40,
	})
	const slugs = teacherCredits(credits)
		.map(({ content }) => textOf(content?.fields?.slug))
		.filter((slug) => /^[\w~-]+$/.test(slug))
		// A question this long still fits into an address.
		.slice(0, 10)
	if (!slugs.length) return
	const entries = await entriesOf([{ slugs }])
	return entries.find((entry) => entry.instructor && names(entry, name))
}

/**
 * The teacher to write. Whoever is recorded as such, else the one who is there
 * already, else the post's owner. The same order as in the mode with Rails.
 */
async function teacherOf(post: Post, entries: Known[], entriesOf: EntriesOf) {
	const known = entries.find((entry) => entry.instructor_name) ?? entries[0]
	const recorded = teacherCredits(post.contributions, post.createdById)
	const [first] = recorded
	if (!first && known) return known
	const teacher =
		!first || first.userId === post.createdById
			? first
			: (recorded.find(({ user }) => names(known, displayName(user?.name))) ?? first)
	const name = displayName((teacher ? teacher.user : post.createdBy)?.name)
	if (!name) {
		console.error(`Post ${post.id} has a teacher without a name`)
		return known
	}
	if (names(known, name)) return known
	const elsewhere = await teacherElsewhere(teacher?.userId ?? post.createdById, name, entriesOf)
	return elsewhere ?? { instructor_name: name, instructor: { name } }
}

/** Without the number from Rails: the index has no field for that one yet. */
const EntryTag = EggheadTagSchema.extend({ fields: EggheadTagFieldsSchema.omit({ id: true }) })

export type Context = {
	/** Who can watch it on egghead.io, for a lesson or a course. */
	access: PostAccess | undefined
	/** The courses egghead.io shows it in, the main one first. */
	courses: { id: string; title: string; slug: string; eggheadPlaylistId?: number | null }[]
	/** How long its video is, in seconds. */
	duration: number | undefined
}

/**
 * A post as an entry of the index the old site left, which egghead.io searches.
 * Everything comes from our own records or from the entry that is there. The other
 * mode asks Rails for the same.
 */
export async function oldEntry(
	post: Post,
	{ access, courses, duration }: Context,
	entriesOf = askIndex,
) {
	const fields = EntryFields.parse(post.fields)
	const { slug, title } = fields
	const kind = kindOf(post.fields)
	// The old index calls courses that.
	const type = kind === 'course' ? 'playlist' : kind
	const found = await entriesOf(searchEntries(post))
	const id = await entryId(post, type, found, entriesOf)
	// Its own entry first. Before that, it may have been another kind. The others go
	// afterwards, so what only they know is kept too.
	const entries = found.toSorted((a, b) => Number(b.id === id) - Number(a.id === id))
	const kept = <T>(read: (entry: Known) => T) => entries.map(read).find(Boolean) || undefined
	const teacher = await teacherOf(post, entries, entriesOf)
	const primary = post.tags.find(({ tagId }) => tagId === fields.primaryTagId)?.tag
	const primaryTag = EntryTag.safeParse(primary)
	const primaryImage = textOf(primary?.fields?.image_url)
	const [course] = courses
	const written = fields.publishedAt ?? fields.published_at
	const published =
		kept((entry) => entry.published_at_timestamp) ??
		written?.getTime() ??
		(kind === 'article' ? post.createdAt?.getTime() : undefined)
	const address =
		kind === 'podcast' && fields.podcastShowSlug
			? `/${fields.podcastShowSlug}/${slug}`
			: `/${slug}`
	return {
		id,
		externalId: ownId(post.id),
		title,
		name: title,
		slug,
		summary: fields.description ?? undefined,
		description: fields.body ?? undefined,
		// The teacher's feed uses it as the entry's id.
		path: kept((entry) => entry.slug === slug && entry.path) || address,
		type,
		// Search says "Free" by this one.
		...(access && { access_state: access }),
		image: fields.image || textOf(post.tags[0]?.tag?.fields?.image_url),
		_tags: post.tags
			.map(({ tag }) => (tag?.deletedAt ? '' : textOf(tag?.fields?.name)))
			.filter(Boolean),
		...(primaryTag.success && { primary_tag: primaryTag.data }),
		...(primaryImage && { primary_tag_image_url: primaryImage }),
		duration: (duration && Math.round(duration)) || kept((entry) => entry.duration),
		...(published && { published_at_timestamp: inMilliseconds(published) }),
		// Never the time of now: `refreshCurrentPost` compares two of these.
		updated_at_timestamp: (post.updatedAt ?? post.createdAt)?.getTime(),
		belongs_to_resource: course?.eggheadPlaylistId ?? null,
		belongs_to_resource_title: course?.title ?? '',
		belongs_to_resource_slug: course?.slug ?? '',
		// Only these four: whatever else goes in becomes a field of the index for good.
		...(course && {
			resources: courses.map(({ id, title, slug, eggheadPlaylistId }) => ({
				id,
				title,
				slug,
				eggheadPlaylistId: eggheadPlaylistId ?? undefined,
			})),
		}),
		instructor_name: teacher?.instructor_name ?? undefined,
		instructor: teacher?.instructor ?? undefined,
	}
}

/**
 * Puts it in. Only then the entries go that it had before, so it's never missing.
 * Every time, also when there were none: another save may have made one since.
 */
export async function writeOldEntry(
	post: Placed,
	entry: Awaited<ReturnType<typeof oldEntry>>,
) {
	await oldIndex().documents().upsert(entry)
	const filter_by = entriesFilter(post, entry.id)
	if (filter_by) await oldIndex().documents().delete({ filter_by })
}

export async function removeOldEntries(post: Placed) {
	await oldIndex().documents().delete({ filter_by: entriesFilter(post) })
}
