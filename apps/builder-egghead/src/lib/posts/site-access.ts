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
import { and, inArray, isNull, sql } from 'drizzle-orm'

import type { PostAccess } from './types'

type Fields = Record<string, unknown>
type Stored = { id: string; type: string; fields: Fields | null }

const isKind = (kind: 'lesson' | 'course', { type, fields }: Stored) =>
	type === kind || (type === 'post' && fields?.postType === kind)

const isLiveCourse = (row: (Stored & { deletedAt: Date | null }) | null) =>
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
 * because `PostSchema` drops the other marks.
 *
 * Articles and podcasts are open to everyone whatever they say, so they're left out.
 */
export async function siteAccess(rows: Stored[]) {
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

	const inCourse = await lessonsInCourse(open.map(({ id }) => id))
	const twins = await railsTwins(open.filter(({ id }) => inCourse.has(id)))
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

/**
 * Which of these egghead.io shows in a course: one that is out, directly or by a
 * section. Like egghead.io, it also counts a link that was removed.
 */
async function lessonsInCourse(ids: string[]) {
	const links = await db.query.contentResourceResource.findMany({
		where: inArray(contentResourceResource.resourceId, ids),
		with: {
			resourceOf: { with: { resourceOf: { with: { resourceOf: true } } } },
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

/**
 * Some lessons were imported twice, and only one of the two rows says what Rails
 * said. In a course, egghead.io follows that row: true is free. An author's own
 * "free" stands without it.
 */
async function railsTwins(lessons: Stored[]) {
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

	const rows = await db.query.contentResource.findMany({
		where: and(
			isNull(contentResource.deletedAt),
			inArray(
				sql`JSON_UNQUOTE(JSON_EXTRACT(${contentResource.fields}, '$.slug'))`,
				asking.map(({ slug }) => slug),
			),
		),
	})
	for (const { id, slug } of asking) {
		const said = new Set(
			rows
				.filter(
					(row) =>
						row.id !== id &&
						row.fields?.slug === slug &&
						isKind('lesson', row) &&
						isRouteableLesson(row.fields),
				)
				.flatMap(({ fields }) => [fields?.isProContent, fields?.is_pro_content])
				.filter((mark) => typeof mark === 'boolean'),
		)
		// Two rows that disagree say nothing.
		if (said.size === 1) free.set(id, said.has(false))
	}
	return free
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
