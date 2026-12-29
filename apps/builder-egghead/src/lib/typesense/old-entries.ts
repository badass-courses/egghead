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
type Placed = {
	id: string
	fields: {
		postType?: unknown
		eggheadLessonId?: unknown
		eggheadPlaylistId?: unknown
	} | null
}

/** The last part of a post's id. It's the end of its first address too. */
const ownId = (id: string) => id.split('_').pop() ?? id

/** Rails numbered everything, so an own id of digits only can be somebody else's. */
const looksNumbered = (id: string) => /^\d+$/.test(ownId(id))

const KINDS = [
	'article',
	'campaign',
	'case-study',
	'lesson',
	'playlist',
	'podcast',
	'post',
	'success-story',
	'talk',
	'tip',
]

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
function searchEntries({ id, fields }: Placed) {
	const numbered = (key: unknown, kinds: string[]) =>
		key
			? [{ kinds, ids: [`${key}`, ...kinds.map((kind) => `${kind}_${key}`)] }]
			: []
	return [
		...numbered(fields?.eggheadLessonId, ['lesson', 'talk', 'tip']),
		// One made in the builder is under its lesson's number. The old site's own are
		// all called `podcast_10`, and aren't it.
		...(fields?.postType === 'podcast' && fields.eggheadLessonId
			? [{ kinds: ['podcast'], ids: [`${fields.eggheadLessonId}`] }]
			: []),
		...numbered(fields?.eggheadPlaylistId, ['playlist']),
		...(looksNumbered(id)
			? [
					{ kinds: ['article', 'podcast'], ids: [ownId(id)] },
					{ kinds: KINDS, ids: [id] },
				]
			: [{ kinds: KINDS, ids: [ownId(id)] }]),
	]
}

/** The filter for a post's entries, but not `kept`. */
export function entriesFilter(post: Placed, kept?: string) {
	return searchEntries(post)
		.map(({ kinds, ids }) => ({ kinds, ids: ids.filter((id) => id !== kept) }))
		.filter(({ ids }) => ids.length)
		.map(
			({ kinds, ids }) =>
				`(id:=[${ids.map((id) => `\`${id}\``).join(', ')}] && type:=[${kinds.join(', ')}])`,
		)
		.join(' || ')
}

/** Its number from Rails if it has one of its kind, so that a save finds the entry it had. */
function entryId({ id, fields }: Placed, kind: string) {
	const number =
		kind === 'course'
			? fields?.eggheadPlaylistId
			: ['lesson', 'podcast', 'talk'].includes(kind) && fields?.eggheadLessonId
	if (number) return `${number}`
	return looksNumbered(id) && !['article', 'podcast'].includes(kind) ? id : ownId(id)
}

const oldIndex = () => createTypesenseClient().collections(getTypesenseCollectionName())

/** What a save keeps of the entry that is there. The import wrote more than we know. */
const KnownEntry = z.object({
	id: z.string(),
	slug: z.string().nullish(),
	path: z.string().nullish(),
	duration: z.number().nullish(),
	published_at_timestamp: z.number().nullish(),
	instructor_name: z.string().nullish(),
	instructor: z.unknown().optional(),
})
type Known = z.infer<typeof KnownEntry>

async function entriesOf(filter_by: string) {
	const { hits = [] } = await oldIndex()
		.documents()
		.search({ q: '*', filter_by, per_page: 50 })
	return hits.map(({ document }) => KnownEntry.parse(document))
}

/** The old site wrote seconds. Together with our time of the save they'd read as 1970. */
const inMilliseconds = (time: number) => (time < 1e11 ? time * 1000 : time)

type Post = Placed & {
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

const EntryFields = z.object({
	title: z.string().min(1),
	slug: z.string().min(1),
	postType: z.string().default('lesson'),
	body: z.string().nullish(),
	description: z.string().nullish(),
	image: z.string().nullish(),
	primaryTagId: z.string().nullish(),
	podcastShowSlug: z.string().nullish(),
	publishedAt: z.coerce.date().nullish(),
	published_at: z.coerce.date().nullish(),
})

const textOf = (value: unknown) => (typeof value === 'string' ? value : '')
const displayName = (name?: string | null) => (name ? normalizeInstructorDisplayName(name) : '')
const names = (entry: Known | undefined, name: string) =>
	!!name && instructorMatchKey(entry?.instructor_name ?? '') === instructorMatchKey(name)

/**
 * The picture and the feed's address of a teacher, from an entry of another post they
 * are recorded for. A name alone proves nothing: two people can share one.
 */
async function teacherElsewhere(userId: string, name: string) {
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
	const entries = await entriesOf(`slug:=[${slugs.map((slug) => `\`${slug}\``).join(', ')}]`)
	return entries.find((entry) => entry.instructor && names(entry, name))
}

/**
 * The teacher to write. Whoever is recorded as such, else the one who is there
 * already, else the post's owner. The same order as in the mode with Rails.
 */
async function teacherOf(post: Post, entries: Known[]) {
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
	const elsewhere = await teacherElsewhere(teacher?.userId ?? post.createdById, name)
	return elsewhere ?? { instructor_name: name, instructor: { name } }
}

/** Without the number from Rails: the index has no field for that one yet. */
const EntryTag = EggheadTagSchema.extend({ fields: EggheadTagFieldsSchema.omit({ id: true }) })

type Context = {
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
export async function oldEntry(post: Post, { access, courses, duration }: Context) {
	const fields = EntryFields.parse(post.fields)
	const { postType: kind, slug, title } = fields
	const id = entryId(post, kind)
	const found = await entriesOf(entriesFilter(post))
	// Its own entry first. Before that, it may have been another kind.
	const entries = found.toSorted((a, b) => Number(b.id === id) - Number(a.id === id))
	const [known] = entries
	const teacher = await teacherOf(post, entries)
	const primary = post.tags.find(({ tagId }) => tagId === fields.primaryTagId)?.tag
	const primaryTag = EntryTag.safeParse(primary)
	const primaryImage = textOf(primary?.fields?.image_url)
	const [course] = courses
	const written = fields.publishedAt ?? fields.published_at
	const published =
		known?.published_at_timestamp ??
		written?.getTime() ??
		(kind === 'article' ? post.createdAt?.getTime() : undefined)
	const address =
		kind === 'podcast' && fields.podcastShowSlug
			? `/${fields.podcastShowSlug}/${slug}`
			: `/${slug}`
	const entry = {
		id,
		externalId: ownId(post.id),
		title,
		name: title,
		slug,
		summary: fields.description ?? undefined,
		description: fields.body ?? undefined,
		// The teacher's feed uses it as the entry's id.
		path: (known?.slug === slug && known.path) || address,
		// The old index calls courses that.
		type: kind === 'course' ? 'playlist' : kind,
		// Search says "Free" by this one.
		...(access && { access_state: access }),
		image: fields.image || textOf(post.tags[0]?.tag?.fields?.image_url),
		_tags: post.tags
			.map(({ tag }) => (tag?.deletedAt ? '' : textOf(tag?.fields?.name)))
			.filter(Boolean),
		...(primaryTag.success && { primary_tag: primaryTag.data }),
		...(primaryImage && { primary_tag_image_url: primaryImage }),
		duration: (duration && Math.round(duration)) || (known?.duration ?? undefined),
		...(published && { published_at_timestamp: inMilliseconds(published) }),
		updated_at_timestamp: post.updatedAt?.getTime() ?? Date.now(),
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
	return { entry, others: found.some((other) => other.id !== id) }
}

/** Puts it in. Only then the entries go that it had before, so it's never missing. */
export async function writeOldEntry(
	post: Placed,
	{ entry, others }: Awaited<ReturnType<typeof oldEntry>>,
) {
	await oldIndex().documents().upsert(entry)
	if (others) await oldIndex().documents().delete({ filter_by: entriesFilter(post, entry.id) })
}

export async function removeOldEntries(post: Placed) {
	await oldIndex().documents().delete({ filter_by: entriesFilter(post) })
}
