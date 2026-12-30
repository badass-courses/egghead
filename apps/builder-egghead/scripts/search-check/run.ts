import { closeSync, fsyncSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { and, asc, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { teacherCredits } from '@/lib/posts/credits'
import type { createTypesenseClient } from '@/lib/typesense/client'
import {
	displayName,
	type EntriesOf,
	KnownEntry,
	oldEntry,
} from '@/lib/typesense/old-entries'
import { searchContexts, searchRows } from '@/lib/typesense/search-rows'
import { canonicalLessonOrderSql } from '../../../web/src/content/canonical-order'

import {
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
type Change = { id: string; before: Entry | null; after: Entry | null }
type Line = Change & { row?: string; reasons: string[] }

export class SearchCheckError extends Error {}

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

async function readRows() {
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
		.where(and(inArray(contentResource.type, kinds), isNull(contentResource.deletedAt)))
	if (!rows.length) throw new SearchCheckError('No data: the database has no pages')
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
		for (const row of part) {
			const read = full.find(({ id }) => id === row.id)
			try {
				if (!read) throw new Error('gone since')
				found.set(row.id, {
					entry: plain(await oldEntry(read, context(row.id), entriesOf)),
					teachers: teacherCredits(read.contributions, read.createdById).flatMap(
						({ userId, user }) => {
							const name = displayName(user?.name)
							return name ? [{ id: userId, name }] : []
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
	const correct = sorted.compare.flatMap(({ entry, row }): Line[] => {
		const now = found.get(row.id)
		if (!now) return []
		const { next, reasons } = corrected(entry, now.entry, now.teachers, written)
		return reasons.length
			? [{ id: entry.id, row: row.id, reasons, before: entry, after: next }]
			: []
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
		else add.set(after.id, { id: after.id, row: row.id, reasons: ['missing'], before: null, after })
	}
	const remove = sorted.remove.map(
		(entry): Line => ({ id: entry.id, reasons: ['not wanted'], before: entry, after: null }),
	)
	return {
		entries,
		rows: rows.length,
		actions: { add: [...add.values()], correct, remove } satisfies Record<Action, Line[]>,
		report: {
			...sorted.report,
			"has a row that can't be read": unreadable,
			'is missing, and another one goes to its place': samePlace,
		},
	}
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
		filter_by: `id:=[${ids.map((id) => `\`${id}\``).join(', ')}]`,
		per_page: ids.length,
	})
	return new Map(hits.map(({ document }) => [EntryLine.parse(document).id, EntryLine.parse(document)]))
}

const isSame = (one: Entry | null | undefined, other: Entry | null | undefined) =>
	isDeepStrictEqual(one ? plain(one) : null, other ? plain(other) : null)

/**
 * Writes the changes, a few at a time. An entry that isn't as it was read has been
 * saved since, and stays. Every write is read again.
 */
export async function write(collection: Collection, changes: Change[]) {
	const result = { written: 0, already: 0, savedSince: 0 }
	for (const part of chunks(changes, 40)) {
		const ids = part.map(({ id }) => id)
		const now = await entriesNow(collection, ids)
		const already = part.filter(({ id, after }) => isSame(now.get(id), after))
		const ours = part.filter(
			(change) => !already.includes(change) && isSame(now.get(change.id), change.before),
		)
		const gone = ours.filter(({ after }) => !after).map(({ id }) => id)
		const put = ours.flatMap(({ after }) => after ?? [])
		if (put.length) await collection.documents().import(put, { action: 'upsert' })
		if (gone.length)
			await collection
				.documents()
				.delete({ filter_by: `id:=[${gone.map((id) => `\`${id}\``).join(', ')}]` })
		const then = await entriesNow(collection, ids)
		const lost = ours.filter(({ id, after }) => !isSame(then.get(id), after))
		if (lost.length)
			throw new SearchCheckError(
				`${lost.length} entries aren't as written. Look before you go on: ${lost.map(({ id }) => id).join(', ')}`,
			)
		result.written += ours.length
		result.already += already.length
		result.savedSince += part.length - ours.length - already.length
	}
	return result
}

const ChangeLine = z.object({
	id: z.string(),
	before: EntryLine.nullable(),
	after: EntryLine.nullable(),
})
export const readChanges = (path: string) =>
	asLines(readFileSync(path, 'utf8')).map((line) => ChangeLine.parse(JSON.parse(line)))
