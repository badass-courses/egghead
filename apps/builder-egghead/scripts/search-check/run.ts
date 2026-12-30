import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { db } from '@/db'
import { accounts, contentResource } from '@/db/schema'
import { teacherCredits } from '@/lib/posts/credits'
import type { createTypesenseClient } from '@/lib/typesense/client'
import {
	displayName,
	type EntriesOf,
	filterFor,
	KnownEntry,
	oldEntry,
} from '@/lib/typesense/old-entries'
import { searchContexts, searchRows } from '@/lib/typesense/search-rows'
import { canonicalLessonOrderSql } from '../../../web/src/content/canonical-order'

import {
	anywhere,
	asOld,
	builderFields,
	corrected,
	type Entry,
	needOrder,
	plain,
	type Row,
	sortOut,
	type Teacher,
	teacherWriter,
} from './compare'

export type Action = 'add' | 'correct' | 'remove'
type Collection = ReturnType<ReturnType<typeof createTypesenseClient>['collections']>
type Change = {
	id: string
	before: Entry | null
	after: Entry | null
	/** Its page as it was read. If that's different by now, nothing is written. */
	row?: Row
}
type Line = Change & { reasons: string[] }

export class SearchCheckError extends Error {}

/** A driver's error can hold a query, an address or a key. Its code says enough. */
export function reasonOf(error: unknown) {
	if (error instanceof SearchCheckError) return error.message
	if (!(error instanceof Error)) return 'No data: unknown error'
	const code = 'code' in error ? error.code : 'httpStatus' in error ? error.httpStatus : ''
	return `No data: ${error.name} ${code}`.trim()
}

const chunks = <T>(items: readonly T[], size: number) =>
	Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
		items.slice(i * size, (i + 1) * size),
	)

const EntryLine = z.object({ id: z.string(), type: z.string() }).passthrough()
const asLines = (text: string) => text.split('\n').filter(Boolean)

/** The whole index. Half of one would make pages look missing, so it's counted. */
async function readIndex(collection: Collection) {
	const { num_documents: expected } = await collection.retrieve()
	const entries = asLines(await collection.documents().export()).map((line) =>
		EntryLine.parse(JSON.parse(line)),
	)
	if (!entries.length || entries.length !== expected)
		throw new SearchCheckError(`No data: read ${entries.length} of ${expected} entries`)
	return entries
}

/** One of a row's fields, as text. JSON's own null counts as none. */
const text = (field: string) =>
	sql<
		string | null
	>`NULLIF(JSON_UNQUOTE(JSON_EXTRACT(${contentResource.fields}, ${sql.raw(`'$.${field}'`)})), 'null')`

/** Every page, or only these. */
async function readRows(ids?: string[]) {
	const kinds = ['post', 'lesson', 'course']
	const rows: Row[] = await db
		.select({
			id: contentResource.id,
			type: contentResource.type,
			postType: text('postType'),
			slug: text('slug'),
			state: text('state'),
			visibility: text('visibility'),
			visibilityState: text('visibilityState'),
			lesson: sql<
				string | null
			>`COALESCE(${text('eggheadLessonId')}, ${text('legacyRailsLessonId')}, ${text('legacyRailsId')})`,
			playlist: sql<
				string | null
			>`COALESCE(${text('eggheadPlaylistId')}, ${text('legacyRailsPlaylistId')}, ${text('legacyRailsId')})`,
			podcast: text('legacyRailsPodcastId'),
		})
		.from(contentResource)
		.where(
			and(
				inArray(contentResource.type, kinds),
				isNull(contentResource.deletedAt),
				...(ids ? [inArray(contentResource.id, ids)] : []),
			),
		)
		.orderBy(asc(contentResource.id))
	if (!rows.length && !ids) throw new SearchCheckError('No data: the database has no pages')
	return rows
}

/** Which of several rows a page shows, by the same order as egghead.io. */
async function readOrder(ids: string[]) {
	if (!ids.length) return new Map<string, number>()
	const rows = await db
		.select({ id: contentResource.id })
		.from(contentResource)
		.where(inArray(contentResource.id, ids))
		.orderBy(sql.raw(canonicalLessonOrderSql('egghead_ContentResource')), asc(contentResource.id))
	return new Map(rows.map(({ id }, i) => [id, i]))
}

/** Each person's accounts on the old site. */
async function railsAccounts(userIds: string[]) {
	if (!userIds.length) return new Map<string, never>()
	const rows = await db
		.select({ userId: accounts.userId, railsId: accounts.providerAccountId })
		.from(accounts)
		.where(and(inArray(accounts.userId, userIds), eq(accounts.provider, 'egghead')))
	return Map.groupBy(rows, ({ userId }) => userId)
}

/** The index as it was read, for the builder's own code to ask. */
function copyOf(entries: Entry[]): EntriesOf {
	const known = entries.map((entry) => ({ type: entry.type, entry: KnownEntry.parse(entry) }))
	const byId = new Map(known.map((found) => [found.entry.id, found]))
	const bySlug = Map.groupBy(known, ({ entry }) => entry.slug)
	return async (wanted) => [
		...new Set(
			wanted.flatMap(({ ids, slugs, kinds }) =>
				(ids ? ids.flatMap((id) => byId.get(id) ?? []) : (slugs ?? []).flatMap((slug) => bySlug.get(slug) ?? []))
					.filter(({ type }) => !kinds || kinds.includes(type))
					.map(({ entry }) => entry),
			),
		),
	]
}

/** What a save in the builder would write for each of these rows. */
async function currentEntries(rows: Row[], entriesOf: EntriesOf) {
	const found = new Map<string, { entry: Entry; teachers: Teacher[] }>()
	const unreadable: Row[] = []
	for (const part of chunks(rows, 50)) {
		const numbers = new Map(part.map((row) => [row.id, builderFields(row)]))
		const full = (await searchRows(part.map(({ id }) => id))).map((row) => ({
			...row,
			fields: { ...row.fields, ...numbers.get(row.id) },
			// Whoever ran the import teaches none of it.
			createdBy: row.type === 'post' ? row.createdBy : { name: null },
		}))
		const context = await searchContexts(full)
		const railsIds = await railsAccounts([
			...new Set(full.flatMap((row) => row.contributions.map(({ userId }) => userId))),
		])
		for (const row of part) {
			const read = full.find(({ id }) => id === row.id)
			try {
				if (!read) throw new Error('gone since')
				found.set(row.id, {
					entry: plain(await oldEntry(read, context(row.id), entriesOf)),
					teachers: teacherCredits(read.contributions, read.createdById).flatMap(
						({ userId, user }) => {
							const name = displayName(user?.name)
							const theirs = railsIds.get(userId) ?? []
							return name
								? [{ id: userId, name, railsIds: theirs.map(({ railsId }) => railsId) }]
								: []
						},
					),
				})
			} catch (error) {
				// Only what's wrong with this one row. A database that's gone ends the run.
				if (!(error instanceof z.ZodError) && !(error instanceof Error && /gone since|No free place/.test(error.message)))
					throw error
				unreadable.push(row)
			}
		}
	}
	return { found, unreadable }
}

/** Reads both sides and says what each action would do. */
export async function plan(collection: Collection) {
	const entries = await readIndex(collection)
	const rows = await readRows()
	const order = await readOrder(needOrder(rows))
	const sorted = sortOut(rows, entries, order)
	const { found, unreadable } = await currentEntries(
		[...sorted.compare.map(({ row }) => row), ...sorted.add],
		copyOf(entries),
	)

	const written = teacherWriter([
		...sorted.compare.map(({ entry, row }) => ({
			entry,
			teachers: found.get(row.id)?.teachers ?? [],
		})),
		...sorted.add.map((row) => ({ teachers: found.get(row.id)?.teachers ?? [] })),
	])
	const otherTeacher: Entry[] = []
	const correct = sorted.compare.flatMap(({ entry, row }): Line[] => {
		const now = found.get(row.id)
		if (!now) return []
		const { next, reasons, isUnclear } = corrected(entry, now.entry, now.teachers, written)
		if (isUnclear) otherTeacher.push(entry)
		return reasons.length ? [{ id: entry.id, row, reasons, before: entry, after: next }] : []
	})
	const add = new Map<string, Line>()
	const samePlace: Row[] = []
	for (const row of sorted.add) {
		const now = found.get(row.id)
		if (!now) continue
		const [teacher] = now.teachers
		// A post is exactly what the builder writes, so its next save changes nothing.
		const after =
			row.type === 'post'
				? now.entry
				: asOld({ ...now.entry, ...(teacher && written(teacher)) })
		if (add.has(after.id)) samePlace.push(row)
		else add.set(after.id, { id: after.id, row, reasons: ['missing'], before: null, after })
	}
	const remove = sorted.remove.map(
		({ entry, row, reason }): Line => ({
			id: entry.id,
			row,
			reasons: [reason],
			before: entry,
			after: null,
		}),
	)
	return {
		entries,
		rows: rows.length,
		actions: { add: [...add.values()], correct, remove } satisfies Record<Action, Line[]>,
		report: {
			...sorted.report,
			'names another teacher than our record, a person decides': otherTeacher,
			"has a row that can't be read": unreadable,
			'is missing, and another one goes to its place': samePlace,
		},
	}
}

const inOrder = (_: string, value: unknown): unknown =>
	value && typeof value === 'object' && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
		: value

/** The count and a short hash: another set of changes has another one, also when it's as many. */
export function markOf(changes: Change[]) {
	const all = changes
		.toSorted((a, b) => (a.id < b.id ? -1 : 1))
		.map(({ id, before, after, row }) => ({ id, before, after, row }))
	const hash = createHash('sha256').update(JSON.stringify(all, inOrder)).digest('hex')
	return `${changes.length}:${hash.slice(0, 8)}`
}

/** Entries can name their teacher's address. They only go where nobody else can look. */
export function writePrivate(path: string, lines: object[]) {
	if (statSync(dirname(path)).mode & 0o077)
		throw new SearchCheckError(`Others can read ${dirname(path)}. Use a folder of mode 700.`)
	const file = openSync(path, 'wx', 0o600)
	try {
		for (const line of lines) writeSync(file, `${JSON.stringify(line)}\n`)
		fsyncSync(file)
	} finally {
		closeSync(file)
	}
	const back = asLines(readFileSync(path, 'utf8')).length
	if (back !== lines.length)
		throw new SearchCheckError(`${path} has ${back} of ${lines.length} lines`)
}

async function entriesNow(collection: Collection, ids: string[]) {
	const { hits = [] } = await collection.documents().search({
		q: '*',
		filter_by: filterFor([{ ids }]),
		per_page: ids.length,
	})
	return new Map(hits.map(({ document }) => [EntryLine.parse(document).id, EntryLine.parse(document)]))
}

const isSame = (one: Entry | null | undefined, other: Entry | null | undefined) =>
	isDeepStrictEqual(one ? plain(one) : null, other ? plain(other) : null)

/** Whether the page has another entry by now, under any of its names. Not one of `mine`. */
async function isInSearch(collection: Collection, { row, after }: Change, mine: Set<string>) {
	if (!after) return false
	const wanted = row ? anywhere(row) : [{ slugs: [`${after.slug}`], kinds: [after.type] }]
	const { hits = [] } = await collection
		.documents()
		.search({ q: '*', filter_by: filterFor(wanted), per_page: 50 })
	return hits.some(({ document }) => !mine.has(EntryLine.parse(document).id))
}

/** What's left to do of a block. Its entries and pages are read last, right before it's written. */
async function lookAgain(collection: Collection, part: Change[], mine: Set<string>) {
	const elsewhere = await Promise.all(
		part.map((change) => !change.before && isInSearch(collection, change, mine)),
	)
	const now = await entriesNow(collection, part.map(({ id }) => id))
	const ids = part.flatMap(({ row }) => row?.id ?? [])
	const rows = new Map((ids.length ? await readRows(ids) : []).map((row) => [row.id, row]))

	const already = part.filter(({ id, after }) => isSame(now.get(id), after))
	const asRead = part.filter(
		(change, i) =>
			!already.includes(change) && !elsewhere[i] && isSame(now.get(change.id), change.before),
	)
	const ours = asRead.filter(({ row }) => !row || isDeepStrictEqual(rows.get(row.id), row))
	const pageChanged = asRead.length - ours.length
	return {
		ours,
		already: already.length,
		pageChanged,
		savedSince: part.length - ours.length - already.length - pageChanged,
	}
}

/**
 * Writes the changes, a few at a time. An entry that isn't as it was read has been
 * saved since, and stays. Every write is read again.
 */
export async function write(collection: Collection, changes: Change[], wayBack: string) {
	const result = { written: 0, already: 0, savedSince: 0, pageChanged: 0 }
	const mine = new Set(changes.map(({ id }) => id))
	for (const part of chunks(changes, 40)) {
		try {
			const { ours, ...rest } = await lookAgain(collection, part, mine)
			await writePart(collection, ours)
			result.written += ours.length
			result.already += rest.already
			result.savedSince += rest.savedSince
			result.pageChanged += rest.pageChanged
		} catch (error) {
			throw new SearchCheckError(
				`Stopped halfway. ${reasonOf(error)}\n${result.written} of ${changes.length} changes are confirmed. The next ${part.length} may be in search or not. ${wayBack}`,
			)
		}
	}
	return result
}

/**
 * How long to wait before each read after a write, 20 seconds in all. Several servers
 * answer behind one address, and a write gets to each of them at its own time.
 */
const READ_AFTER_MS = [0, 200, 500, 1000, 2000, 3000, 4000, 5000, 5000]

/** Writes once, and reads until everything has been seen as written. */
async function writePart(collection: Collection, ours: Change[]) {
	if (!ours.length) return
	const gone = ours.filter(({ after }) => !after).map(({ id }) => id)
	const put = ours.flatMap(({ after }) => after ?? [])
	if (put.length) await collection.documents().import(put, { action: 'upsert' })
	if (gone.length) await collection.documents().delete({ filter_by: filterFor([{ ids: gone }]) })

	let open = ours
	for (const ms of READ_AFTER_MS) {
		await wait(ms)
		const now = await entriesNow(collection, open.map(({ id }) => id))
		open = open.filter(({ id, after }) => !isSame(now.get(id), after))
		if (!open.length) return
	}
	throw new SearchCheckError(
		`${open.length} entries aren't as written, also after 20 seconds. Look before you go on: ${open.map(({ id }) => id).join(', ')}.`,
	)
}

const maybe = z.string().nullable()
const RowLine = z.strictObject({
	id: z.string(),
	type: z.string(),
	postType: maybe,
	slug: maybe,
	state: maybe,
	visibility: maybe,
	visibilityState: maybe,
	lesson: maybe,
	playlist: maybe,
	podcast: maybe,
}) satisfies z.ZodType<Row>
const ChangeLine = z.object({
	id: z.string(),
	before: EntryLine.nullable(),
	after: EntryLine.nullable(),
	row: RowLine.optional(),
})
export const readChanges = (path: string) =>
	asLines(readFileSync(path, 'utf8')).map((line) => ChangeLine.parse(JSON.parse(line)))
