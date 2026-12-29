import 'server-only'

import { db } from '@/db'
import { contentResource, contentResourceResource } from '@/db/schema'
import { courseAccessFromFields } from '@egghead/core/course-access'
import {
	lessonExplicitlyProFromFields,
	lessonFreeForeverFromFields,
	lessonHasRailsProContentSignal,
	lessonRequiresAccess,
} from '@egghead/core/lesson-access'
import { isPublishedResource, isRouteableLesson } from '@egghead/core/publication'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'

import type { PostAccess } from './types'

type Reader = Pick<typeof db, 'query' | 'select'>
type Fields = Record<string, unknown>
type Kind = { type: string; fields: Fields | null }
type Stored = Kind & { id: string }

const isKind = (kind: 'lesson' | 'course', { type, fields }: Kind) =>
	type === kind || (type === 'post' && fields?.postType === kind)

const isLiveCourse = (row: (Kind & { deletedAt: Date | null }) | null) =>
	!!row &&
	!row.deletedAt &&
	isPublishedResource(row.fields ?? {}) &&
	isKind('course', row)

/**
 * Who can watch it on egghead.io today: members ("pro") or everyone ("free").
 *
 * Imported posts carry several marks for this, and egghead.io has an order for
 * them in which `access` comes late. So `access` alone can say "pro" for a lesson
 * that everyone can watch. This follows the same order (`getLessonBySlug` on web;
 * site-access.mysql.test.ts holds the two together). It takes the rows as stored,
 * because `PostSchema` drops the other marks. If another row has the same address
 * and egghead.io shows that one, the answer still is about the row asked for.
 *
 * Articles and podcasts are open to everyone whatever they say, so they're left out.
 */
export async function siteAccess(rows: Stored[], reader: Reader = db) {
	const access = new Map<string, PostAccess>()
	const open: Stored[] = []
	for (const row of rows) {
		const fields = row.fields ?? {}
		if (isKind('course', row)) access.set(row.id, courseAccessFromFields(fields))
		else if (!isKind('lesson', row)) continue
		else if (lessonHasRailsProContentSignal(fields))
			access.set(row.id, lessonFreeForeverFromFields(fields) ? 'free' : 'pro')
		else open.push(row)
	}
	if (!open.length) return access

	const inCourse = await lessonsInCourse(open.map(({ id }) => id), reader)
	const twins = await railsTwins(open.filter(({ id }) => inCourse.has(id)), reader)
	for (const { id, fields: stored } of open) {
		const fields = stored ?? {}
		const locked = lessonRequiresAccess({
			courseLinked: inCourse.has(id),
			freeForever: twins.get(id) ?? lessonFreeForeverFromFields(fields),
			isProContent: lessonExplicitlyProFromFields(fields),
		})
		access.set(id, locked ? 'pro' : 'free')
	}
	return access
}

/** What says whether egghead.io shows a course or a section. */
const shownBy = { type: true, deletedAt: true, fields: true } as const

/**
 * Which of these egghead.io shows in a course: one that is out, directly or by a
 * section. Like egghead.io, it also counts a link that was removed.
 */
async function lessonsInCourse(ids: string[], reader: Reader) {
	const links = await reader.query.contentResourceResource.findMany({
		where: inArray(contentResourceResource.resourceId, ids),
		columns: { resourceId: true },
		with: {
			resourceOf: {
				columns: shownBy,
				with: {
					resourceOf: {
						columns: { resourceId: true },
						with: { resourceOf: { columns: shownBy } },
					},
				},
			},
		},
	})
	const found = new Set<string>()
	for (const { resourceId, resourceOf: parent } of links) {
		if (!parent) continue
		const throughSection =
			parent.type === 'section' &&
			!parent.deletedAt &&
			isPublishedResource(parent.fields ?? {}) &&
			parent.resourceOf.some((link) => isLiveCourse(link.resourceOf))
		if (isLiveCourse(parent) || throughSection) found.add(resourceId)
	}
	return found
}

/** One field, or null if it isn't there. In a `where`, MySQL's index on `slug` fits. */
const text = (field: string) =>
	sql<
		string | null
	>`JSON_UNQUOTE(JSON_EXTRACT(${contentResource.fields}, ${sql.raw(`'$.${field}'`)}))`

/** The same, but `true` and "true" stay different. */
const json = (field: string) =>
	sql<
		string | null
	>`CAST(JSON_EXTRACT(${contentResource.fields}, ${sql.raw(`'$.${field}'`)}) AS CHAR)`

/**
 * Some lessons were imported twice, and only one of the two rows says what Rails
 * said. In a course, egghead.io follows that row: true is free. An author's own
 * "free" stands without it.
 */
async function railsTwins(lessons: Stored[], reader: Reader) {
	const free = new Map<string, boolean>()
	const asking = lessons.flatMap(({ id, fields }) => {
		const authorFree =
			typeof fields?.access === 'string' &&
			fields.access.trim().toLowerCase() === 'free' &&
			!lessonExplicitlyProFromFields(fields)
		return typeof fields?.slug === 'string' && !authorFree
			? [{ id, slug: fields.slug }]
			: []
	})
	if (!asking.length) return free

	// Only what decides it: a row's fields can hold a long text.
	const rows = await reader
		.select({
			id: contentResource.id,
			slug: text('slug'),
			state: text('state'),
			visibility: text('visibility'),
			visibilityState: text('visibilityState'),
			isProContent: json('isProContent'),
			is_pro_content: json('is_pro_content'),
		})
		.from(contentResource)
		.where(
			and(
				isNull(contentResource.deletedAt),
				inArray(
					text('slug'),
					asking.map(({ slug }) => slug),
				),
				or(
					eq(contentResource.type, 'lesson'),
					and(eq(contentResource.type, 'post'), eq(text('postType'), 'lesson')),
				),
			),
		)
	for (const { id, slug } of asking) {
		const said = new Set(
			rows
				.filter(
					(row) =>
						row.id !== id &&
						row.slug === slug &&
						isRouteableLesson({
							state: row.state ?? undefined,
							visibility: row.visibility ?? undefined,
							visibilityState: row.visibilityState ?? undefined,
						}),
				)
				.flatMap((row) => [row.isProContent, row.is_pro_content])
				.filter((mark) => mark === 'true' || mark === 'false'),
		)
		// Two rows that disagree say nothing.
		if (said.size === 1) free.set(id, said.has('false'))
	}
	return free
}

type Row = typeof contentResource.$inferSelect
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
export type LessonAccessChange = { row: Row; before: PostAccess; after: PostAccess }

/** Compare the site's answer before and after a change on the same connection. */
export async function trackLessonAccess(tx: Transaction, rows: Row[]) {
	const original = await siteAccess(rows, tx)
	return async () => {
		const proposed = await siteAccess(rows, tx)
		const changes: LessonAccessChange[] = []
		for (const row of rows) {
			const before = original.get(row.id)
			const after = proposed.get(row.id)
			if (before && after && before !== after && isKind('lesson', row))
				changes.push({ row, before, after })
		}
		return { proposed, changes }
	}
}

/** Follow the same direct and section links as lessonsInCourse, including old links. */
export async function trackCoursePublication(tx: Transaction, id: string) {
	const children = (ids: string[]) => tx
		.select({ row: contentResource })
		.from(contentResourceResource)
		.innerJoin(contentResource, eq(contentResource.id, contentResourceResource.resourceId))
		.where(and(inArray(contentResourceResource.resourceOfId, ids), isNull(contentResource.deletedAt)))
		.for('update')
	const rows = await children([id])
	const sections = rows.flatMap(({ row }) => row.type === 'section' ? [row.id] : [])
	if (sections.length) rows.push(...await children(sections))
	const lessons = new Map<string, Row>()
	for (const { row } of rows)
		if (isKind('lesson', row) && row.fields?.state !== 'deleted') lessons.set(row.id, row)
	return trackLessonAccess(tx, [...lessons.values()])
}

/** Every mark for one choice, so that no older one is left to say the opposite. */
export function accessMarks(access: PostAccess) {
	const paid = access === 'pro'
	return {
		access,
		accessState: access,
		isProContent: paid,
		is_pro_content: paid,
		freeAccess: !paid,
		free_forever: !paid,
		freeForever: !paid,
	}
}
