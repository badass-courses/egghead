import { isDeepStrictEqual } from 'node:util'
import { instructorMatchKey } from '@egghead/core/instructor-encoding'
import { DOUBLE_LESSONS, LOOK_ALIKE_COURSES } from '@egghead/core/look-alikes'
import {
	isListedResource,
	isPublishedResource,
	isRouteableLesson,
} from '@egghead/core/publication'

import { searchEntries, type Wanted } from '@/lib/typesense/old-entries'

/** What belongs into search, what's in it, and how the two differ. Nothing here reads or writes. */

export type Entry = Record<string, unknown> & { id: string; type: string }

/** A page's row, without its texts. */
export type Row = {
	id: string
	type: string
	postType: string | null
	slug: string | null
	state: string | null
	visibility: string | null
	visibilityState: string | null
	lesson: string | null
	playlist: string | null
	podcast: string | null
}

/** These two courses are in search under an earlier address, which isn't a page any more. */
const RIGHT_ADDRESS = new Map([
	['13716', 'domain-data-modeling-using-typescript-aliases-brand-types-and-value-objects-4daf0ac1'],
	['13721', 'get-started-with-solidstart-e883d6d9'],
])

/** Courses that never were one, and copies that egghead.io forwards to the full course. */
const NOT_A_COURSE = new Set([
	...LOOK_ALIKE_COURSES.keys(),
	'another-course~kyb1h',
	'pure-react-pro-07813b66',
])

/** Lessons that were recorded again. Search has the newer ones too. */
const RECORDED_AGAIN = new Set([5170, 5171, 5172, 5174, 5175, 5176].map((id) => `lesson_${id}`))

/** The old index calls courses that. */
const COURSE = 'playlist'

export const kindOfRow = (row: Row) =>
	row.type === 'post' ? row.postType || 'lesson' : row.type
const typeOf = (row: Row) => (kindOfRow(row) === 'course' ? COURSE : kindOfRow(row))
const textOf = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

const marks = ({ state, visibility, visibilityState }: Row) => ({
	state: state ?? undefined,
	visibility: visibility ?? undefined,
	visibilityState: visibilityState ?? undefined,
})
const isLesson = (row: Row) => typeOf(row) === 'lesson'
const isListed = (row: Row) => isListedResource(marks(row))
/** A retired lesson keeps its page, and its place in search. */
const opens = (row: Row) =>
	(isLesson(row) ? isRouteableLesson : isPublishedResource)(marks(row))
const isUnlisted = ({ visibility, visibilityState }: Row) =>
	[visibility, visibilityState].some((mark) => mark?.toLowerCase() === 'unlisted')

const isNotWanted = (type: string, slug: string) =>
	type === COURSE ? NOT_A_COURSE.has(slug) : type === 'lesson' && DOUBLE_LESSONS.has(slug)

/** The names the builder looks under, as it does for its own posts. */
export const builderFields = ({ type, lesson, playlist }: Row) =>
	type === 'post'
		? {}
		: { postType: type, eggheadLessonId: lesson, eggheadPlaylistId: playlist }

/** Where a row's entry can be. The import wrote some numbers under other names. */
function placesOf(row: Row): Wanted[] {
	const kind = kindOfRow(row)
	return [
		...searchEntries({
			id: row.id,
			fields: {
				postType: kind,
				eggheadLessonId: kind === 'course' ? null : row.lesson,
				eggheadPlaylistId: kind === 'course' ? row.playlist : null,
			},
		}),
		...(row.podcast ? [{ kinds: ['podcast'], ids: [`podcast_${row.podcast}`] }] : []),
	]
}

const addressOf = (entry: Entry) => RIGHT_ADDRESS.get(entry.id) ?? textOf(entry.slug)
const at = (type: string, slug: string) => `${type} ${slug}`

/** One row for each entry, and what's left over on both sides. */
export function pairs(rows: Row[], entries: Entry[], order: ReadonlyMap<string, number>) {
	const byId = new Map(entries.map((entry) => [entry.id, entry]))
	const claims = new Map<string, Row[]>()
	const entriesOf = new Map<string, Entry[]>()
	const claim = (row: Row, entry: Entry) => {
		claims.set(entry.id, [...(claims.get(entry.id) ?? []), row])
		entriesOf.set(row.id, [...(entriesOf.get(row.id) ?? []), entry])
	}
	// First by number or id: a page can have got another address since.
	for (const row of rows)
		for (const id of new Set(
			placesOf(row).flatMap(({ ids = [], kinds = [] }) =>
				ids.filter((id) => kinds.includes(byId.get(id)?.type ?? '')),
			),
		)) {
			const entry = byId.get(id)
			if (entry) claim(row, entry)
		}
	const free = Map.groupBy(
		entries.filter(({ id }) => !claims.has(id)),
		(entry) => at(entry.type, addressOf(entry)),
	)
	for (const row of rows)
		if (row.slug && !entriesOf.has(row.id))
			for (const entry of free.get(at(typeOf(row), row.slug)) ?? []) claim(row, entry)

	// Some pages have several rows. The one the page shows comes first.
	const rank = (entry: Entry | undefined, row: Row) => [
		Number(!!entry && typeOf(row) !== entry.type),
		Number(!opens(row)),
		Number(!!entry && row.slug !== addressOf(entry)),
		order.get(row.id) ?? 0,
		Number(!isListed(row)),
	]
	const best = (candidates: Row[], entry?: Entry) =>
		candidates.toSorted((a, b) => {
			const [one, other] = [rank(entry, a), rank(entry, b)]
			const differs = one.findIndex((value, i) => value !== other[i])
			return differs < 0
				? a.id.localeCompare(b.id)
				: (one[differs] ?? 0) - (other[differs] ?? 0)
		})[0]

	const found: { entry: Entry; row: Row }[] = []
	const twice: Entry[] = []
	const alone: Entry[] = []
	for (const entry of entries) {
		const row = best(claims.get(entry.id) ?? [], entry)
		if (!row) alone.push(entry)
		else if (entriesOf.get(row.id)?.[0] === entry) found.push({ entry, row })
		else twice.push(entry)
	}

	// A page with several rows is missing once, and only if none of them has an entry.
	const known = new Set(rows.filter(({ id }) => entriesOf.has(id)).map((row) => at(typeOf(row), row.slug ?? '')))
	const without = rows.filter(
		(row) => row.slug && !entriesOf.has(row.id) && isListed(row) && !known.has(at(typeOf(row), row.slug)),
	)
	const missing = [
		...Map.groupBy(without, (row) => at(typeOf(row), row.slug ?? '')).values(),
	].flatMap((same) => best(same) ?? [])
	return { found, twice, alone, missing }
}

/** Rows that share an entry or an address: which one shows is then a matter of order. */
export function needOrder(rows: Row[]) {
	const keys = (row: Row) => [
		at(typeOf(row), row.slug ?? ''),
		...(row.lesson ? [`number ${row.lesson}`] : []),
	]
	const shared = Map.groupBy(rows.filter(isLesson).flatMap((row) => keys(row).map((key) => ({ key, row }))), ({ key }) => key)
	return [
		...new Set(
			[...shared.values()].filter((same) => same.length > 1).flatMap((same) => same.map(({ row }) => row.id)),
		),
	]
}

/** What to do about each of them. */
export function sortOut(rows: Row[], entries: Entry[], order: ReadonlyMap<string, number>) {
	const { found, twice, alone, missing } = pairs(rows, entries, order)
	const unwanted = (entry: Entry) => isNotWanted(entry.type, addressOf(entry))
	const recordedAgain = (entry: Entry) => RECORDED_AGAIN.has(entry.id)
	const paired = found.filter(({ entry }) => !unwanted(entry))
	const canAdd = (row: Row) => ['lesson', 'course', 'talk'].includes(kindOfRow(row))
	const wanted = missing.filter((row) => !isNotWanted(typeOf(row), row.slug ?? ''))
	return {
		remove: [
			...found.map(({ entry }) => entry).filter(unwanted),
			...twice.filter(unwanted),
			// A lesson that has a row again isn't gone.
			...alone.filter((entry) => unwanted(entry) || recordedAgain(entry)),
		],
		compare: paired.filter(({ row }) => opens(row)),
		add: wanted.filter(canAdd),
		report: {
			'has no row, a person decides': alone.filter(
				(entry) => !unwanted(entry) && !recordedAgain(entry),
			),
			'is there a second time': twice.filter((entry) => !unwanted(entry)),
			"has a page that doesn't open": paired
				.filter(({ row }) => !opens(row))
				.map(({ entry }) => entry),
			'is unlisted now': paired
				.filter(({ row }) => opens(row) && isUnlisted(row))
				.map(({ entry }) => entry),
			'is missing, of a kind this leaves alone': wanted.filter((row) => !canAdd(row)),
			'is missing, and a copy': missing.filter((row) => !wanted.includes(row)),
			// egghead.io's lists still show these: they read the other mark.
			'is unlisted by its second mark only': rows.filter(
				(row) => isListed({ ...row, visibilityState: null }) && isUnlisted(row),
			),
		},
	}
}

const topicsOf = (value: unknown) =>
	Array.isArray(value) ? [...new Set(value.map(textOf).filter(Boolean))].toSorted() : []
/** The old site wrote a tag's name at its top, the builder under `fields`. */
function primaryOf(tag: unknown): string {
	if (typeof tag !== 'object' || !tag) return ''
	if ('name' in tag) return textOf(tag.name)
	return 'fields' in tag ? primaryOf(tag.fields) : ''
}

export type Teacher = { id: string; name: string }
const nameKey = (name: unknown) => instructorMatchKey(textOf(name))

/**
 * What to write about a teacher whose name search doesn't have for this page. Their
 * feed finds them by the address in `instructor`, so a bare name isn't enough.
 */
export function teacherWriter(pages: { entry?: Entry; teachers: Teacher[] }[]) {
	const known = new Map<string, Entry>()
	const names = new Set<string>()
	for (const { entry, teachers } of pages)
		for (const { id, name } of teachers) {
			names.add(nameKey(name))
			if (entry?.instructor && nameKey(entry.instructor_name) === nameKey(name) && !known.has(id))
				known.set(id, entry)
		}
	return ({ id, name }: Teacher, there?: Entry) => {
		const theirs = known.get(id)
		// Nobody goes by the name that's there: it's what this person was called before.
		const renamed = !theirs && !!there?.instructor && !names.has(nameKey(there.instructor_name))
		const from = theirs ?? (renamed ? there : undefined)
		const instructor = typeof from?.instructor === 'object' ? from.instructor : null
		return {
			instructor_name: name,
			instructor: {
				...instructor,
				...(renamed && instructor && 'full_name' in instructor && { full_name: name }),
				...((!instructor || (renamed && 'name' in instructor)) && { name }),
			},
			// The old site's own fields for the same. Without them, they're somebody else's.
			instructor_avatar_url: from?.instructor_avatar_url,
			instructor_path: from?.instructor_path,
			instructor_url: from?.instructor_url,
		}
	}
}

/**
 * The entry with our words in it. `now` is what a save in the builder would write.
 * Where our record is empty, what search has stays: the old site knew more than we
 * took over. The address stays too, because podcast apps know episodes by it.
 */
export function corrected(
	entry: Entry,
	now: Entry,
	teachers: Teacher[],
	written: ReturnType<typeof teacherWriter>,
) {
	const next: Entry = { ...entry }
	const reasons: string[] = []
	const put = (reason: string, values: Record<string, unknown>) => {
		reasons.push(reason)
		Object.assign(next, values)
	}

	if (RIGHT_ADDRESS.has(entry.id) && entry.slug !== now.slug)
		put('address', { slug: now.slug, path: now.path })
	if (textOf(now.title) && textOf(now.title) !== textOf(entry.title))
		put('title', { title: now.title, name: now.title })
	if (textOf(now.summary) && textOf(now.summary) !== textOf(entry.summary))
		put('description', { summary: now.summary })
	// Search shows this one first. The old site's entries don't have it.
	if (textOf(entry.description) && textOf(now.description) && textOf(now.description) !== textOf(entry.description))
		put('text', { description: now.description })

	const topics = topicsOf(now._tags)
	if (topics.length && !isDeepStrictEqual(topics, topicsOf(entry._tags)))
		put('topics', { _tags: now._tags })
	if (primaryOf(now.primary_tag) && primaryOf(now.primary_tag) !== primaryOf(entry.primary_tag))
		put('main topic', {
			primary_tag: now.primary_tag,
			primary_tag_image_url: now.primary_tag_image_url,
		})

	const [teacher] = teachers
	if (teacher && !teachers.some(({ name }) => nameKey(name) === nameKey(entry.instructor_name)))
		put('teacher', written(teacher, entry))

	const course = textOf(now.belongs_to_resource_slug)
	if (
		course &&
		(course !== textOf(entry.belongs_to_resource_slug) ||
			textOf(now.belongs_to_resource_title) !== textOf(entry.belongs_to_resource_title))
	)
		put('course', {
			belongs_to_resource:
				now.belongs_to_resource ??
				(course === entry.belongs_to_resource_slug ? entry.belongs_to_resource : null),
			belongs_to_resource_title: now.belongs_to_resource_title,
			belongs_to_resource_slug: now.belongs_to_resource_slug,
			resources: now.resources,
		})
	// egghead.io reads it for lessons only.
	if (entry.type === 'lesson' && now.access_state && now.access_state !== entry.access_state)
		put('free mark', { access_state: now.access_state })
	return { next: plain(next), reasons }
}

/** As the index keeps it: a value that is undefined or null isn't there. */
export const plain = (entry: object): Entry =>
	JSON.parse(JSON.stringify(entry), (_, value) => value ?? undefined)

const inSeconds = (time: unknown) =>
	typeof time === 'number' && time > 1e11 ? Math.round(time / 1000) : time

/**
 * An imported page isn't new. The old site's entries have seconds where ours have
 * milliseconds, so with these it doesn't come before what the teachers just saved.
 */
export const asOld = (entry: Entry): Entry =>
	plain({
		...entry,
		published_at_timestamp: inSeconds(entry.published_at_timestamp),
		updated_at_timestamp: inSeconds(entry.updated_at_timestamp),
	})
