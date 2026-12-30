import { isDeepStrictEqual } from 'node:util'
import { instructorMatchKey } from '@egghead/core/instructor-encoding'
import { DOUBLE_LESSONS, LOOK_ALIKE_COURSES } from '@egghead/core/look-alikes'
import {
	isListedResource,
	isPublishedResource,
	isRouteableLesson,
} from '@egghead/core/publication'

import { searchEntries, type Wanted } from '@/lib/typesense/old-entries'
import { REPLACED_LESSONS } from '../../../web/src/routing/replaced-lessons'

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
const saysUnlisted = (mark: string | null) => mark?.toLowerCase() === 'unlisted'
const isUnlisted = ({ visibility, visibilityState }: Row) =>
	[visibility, visibilityState].some(saysUnlisted)

const isNotWanted = (type: string, slug: string) =>
	type === COURSE ? NOT_A_COURSE.has(slug) : type === 'lesson' && DOUBLE_LESSONS.has(slug)

/** A row's own number. Rails counted lessons and courses each from 1, so never the other one. */
function numbersOf(row: Row) {
	const isCourse = kindOfRow(row) === 'course'
	return {
		postType: kindOfRow(row),
		eggheadLessonId: isCourse ? null : row.lesson,
		eggheadPlaylistId: isCourse ? row.playlist : null,
	}
}

/** The names the builder looks under, as it does for its own posts. */
export const builderFields = (row: Row) => (row.type === 'post' ? {} : numbersOf(row))

/** Where a row's entry can be. The import wrote some numbers under other names. */
function placesOf(row: Row): Wanted[] {
	return [
		...searchEntries({ id: row.id, fields: numbersOf(row) }),
		...(row.podcast ? [{ kinds: ['podcast'], ids: [`podcast_${row.podcast}`] }] : []),
	]
}

/** Everywhere an entry of this page could be by now: under its numbers, its id or its address. */
export const anywhere = (row: Row): Wanted[] => [
	...placesOf(row),
	...(row.slug ? [{ slugs: [row.slug], kinds: [typeOf(row)] }] : []),
]

const addressOf = (entry: Entry) => RIGHT_ADDRESS.get(entry.id) ?? textOf(entry.slug)
const at = (type: string, slug: string) => `${type} ${slug}`
/** The page that stays, if this one is a copy of it. */
const fullOf = (entry: Entry) =>
	entry.type === COURSE
		? LOOK_ALIKE_COURSES.get(addressOf(entry))
		: DOUBLE_LESSONS.get(addressOf(entry))?.stays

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

	const found: Pair[] = []
	const twice: Pair[] = []
	const alone: Entry[] = []
	const won = new Map<string, Pair[]>()
	for (const entry of entries) {
		const row = best(claims.get(entry.id) ?? [], entry)
		if (row) won.set(row.id, [...(won.get(row.id) ?? []), { entry, row }])
		else alone.push(entry)
	}
	// Of what is a row's own, the first place counts. Another row can have won that one.
	for (const [id, own] of won) {
		const places = entriesOf.get(id) ?? []
		const [first, ...others] = own.toSorted(
			(a, b) => places.indexOf(a.entry) - places.indexOf(b.entry),
		)
		if (first) found.push(first)
		twice.push(...others)
	}

	const pages = [
		...Map.groupBy(rows.filter(({ slug }) => slug), (row) => at(typeOf(row), row.slug ?? '')).values(),
	].map((same) => ({ same, front: best(same) }))
	const shownAt = Map.groupBy(
		pages.flatMap(({ front }) => (front && opens(front) ? [front] : [])),
		({ slug }) => slug ?? '',
	)
	const addresses = new Set(entries.map((entry) => at(entry.type, addressOf(entry))))
	// Missing once, however many rows it has, and only if none of them has an entry, and
	// none is at its address. Then the row it shows decides whether it's listed, not one
	// behind it.
	const missing = pages.flatMap(({ same, front }) =>
		front &&
		isListed(front) &&
		!same.some(({ id }) => entriesOf.has(id)) &&
		!addresses.has(at(typeOf(front), front.slug ?? ''))
			? [front]
			: [],
	)
	return {
		found,
		twice,
		alone,
		missing,
		/**
		 * Whether people see another row at the entry's address, though its number is this
		 * one's. If nothing is there any more, the address of this row decides.
		 */
		leadsElsewhere: ({ entry, row }: Pair) => {
			const there = shownAt.get(addressOf(entry)) ?? shownAt.get(row.slug ?? '') ?? []
			const ofItsType = there.filter((front) => typeOf(front) === entry.type)
			return there.length > 0 && !(ofItsType.length ? ofItsType : there).includes(row)
		},
	}
}
type Pair = { entry: Entry; row: Row }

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
	const { found, twice, alone, missing, leadsElsewhere } = pairs(rows, entries, order)
	const unwanted = (entry: Entry) => isNotWanted(entry.type, addressOf(entry))
	const recordedAgain = (entry: Entry) => RECORDED_AGAIN.has(entry.id)
	// A copy only goes when people still find the full one, by an entry of its own.
	const inSearch = new Set(
		found.flatMap(({ entry, row }) =>
			isListed(row) && row.slug === addressOf(entry) && !unwanted(entry) ? [at(entry.type, row.slug)] : [],
		),
	)
	const canGo = (entry: Entry) => {
		const full = fullOf(entry)
		return !full || inSearch.has(at(entry.type, full))
	}
	const copies = [
		...[...found, ...twice].map(({ entry }) => entry),
		...alone,
	].filter(unwanted)
	// A save in the builder takes these out too.
	const isHidden = ({ row }: Pair) => opens(row) && saysUnlisted(row.visibility)
	const hidden = [...found, ...twice].filter(
		(pair) => !unwanted(pair.entry) && !leadsElsewhere(pair) && isHidden(pair),
	)
	const ofOthers = found.filter((pair) => !unwanted(pair.entry) && leadsElsewhere(pair))
	const paired = found.filter(
		(pair) => !unwanted(pair.entry) && !hidden.includes(pair) && !ofOthers.includes(pair),
	)
	// Two rows of a page can each have an entry too. The one it shows is the first.
	const sharing = Map.groupBy([...paired, ...ofOthers], ({ entry }) => at(entry.type, addressOf(entry)))
	const second = [
		...twice.filter((pair) => !unwanted(pair.entry) && !hidden.includes(pair)),
		...[...sharing.values()].flatMap(([, ...others]) => others),
	]
	const canAdd = (row: Row) => ['lesson', 'course', 'talk'].includes(kindOfRow(row))
	const wanted = missing.filter((row) => !isNotWanted(typeOf(row), row.slug ?? ''))

	const going = (reason: string, entry: Entry, row?: Row) => ({ entry, row, reason })
	return {
		remove: [
			...copies.filter(canGo).map((entry) => going('not wanted', entry)),
			// A lesson that has a row again isn't gone.
			...alone
				.filter((entry) => !unwanted(entry) && recordedAgain(entry))
				.map((entry) => going('not wanted', entry)),
			...hidden.map(({ entry, row }) => going('its page is unlisted', entry, row)),
		],
		compare: paired.filter(({ row }) => opens(row)),
		add: wanted.filter(canAdd),
		report: {
			'has no row, a person decides': alone.filter(
				(entry) => !unwanted(entry) && !recordedAgain(entry),
			),
			"is a copy, and the full one isn't in search": copies.filter((entry) => !canGo(entry)),
			'is there a second time': second.map(({ entry }) => entry),
			'its address shows another row': ofOthers.map(({ entry }) => entry),
			// Search on the site leaves tips out, so this is how people find them.
			'forwards to a tip': paired
				.map(({ entry }) => entry)
				.filter((entry) => entry.type === 'lesson' && REPLACED_LESSONS.has(addressOf(entry).toLowerCase())),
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

/** `railsIds`: their accounts on the old site. */
export type Teacher = { id: string; name: string; railsIds: string[] }
const nameKey = (name: unknown) => instructorMatchKey(textOf(name))
const ofInstructor = (entry: Entry | undefined, name: string): unknown =>
	Object.entries(entry?.instructor ?? {}).find(([key]) => key === name)?.[1]
/** The address of their feed. */
const feedOf = (entry?: Entry) => textOf(ofInstructor(entry, 'slug'))
const profileOf = (entry?: Entry) => ({
	// The old site's own fields for the same. Without them, they're somebody else's.
	instructor_avatar_url: entry?.instructor_avatar_url,
	instructor_path: entry?.instructor_path,
	instructor_url: entry?.instructor_url,
})

/**
 * What to write about a teacher whose name search doesn't have for this page. Their
 * feed finds them by the address in `instructor`, so a bare name isn't enough. Nothing
 * if that would take the feed from whoever is there: then a person has to look.
 */
export function teacherWriter(pages: { entry?: Entry; teachers: Teacher[] }[]) {
	const known = new Map<string, Entry>()
	for (const { entry, teachers } of pages)
		for (const { id, name } of teachers)
			if (
				entry?.instructor &&
				nameKey(entry.instructor_name) === nameKey(name) &&
				(!known.has(id) || (!feedOf(known.get(id)) && feedOf(entry)))
			)
				known.set(id, entry)
	return ({ id, name, railsIds }: Teacher, there?: Entry) => {
		const theirs = known.get(id)
		const account = ofInstructor(there, 'user_id')
		// The same person by the number of their account, under the name they had before.
		const renamed = !feedOf(theirs) && !!account && railsIds.includes(`${account}`)
		const isFree = !there || (!there.instructor && !textOf(there.instructor_name))
		if (!feedOf(theirs) && !renamed && !isFree) return
		const from = renamed ? there : theirs
		const instructor = typeof from?.instructor === 'object' ? from.instructor : null
		return {
			instructor_name: name,
			instructor: {
				...instructor,
				...(renamed && instructor && 'full_name' in instructor && { full_name: name }),
				...((!instructor || (renamed && 'name' in instructor)) && { name }),
			},
			...profileOf(from),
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
	const isOther =
		!!teacher && !teachers.some(({ name }) => nameKey(name) === nameKey(entry.instructor_name))
	const theirs = isOther ? written(teacher, entry) : undefined
	if (theirs) put('teacher', theirs)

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
	return { next: plain(next), reasons, isUnclear: isOther && !theirs }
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
