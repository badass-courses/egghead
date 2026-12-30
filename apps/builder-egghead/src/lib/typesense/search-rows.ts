import 'server-only'

import { LOOK_ALIKE_COURSES } from '@egghead/core/look-alikes'
import { isListedResource } from '@egghead/core/publication'
import { db } from '@/db'
import {
	contentResource,
	contentResourceResource,
	contentResourceTag,
} from '@/db/schema'
import { activeCredits } from '@/lib/posts/credits'
import { siteAccess } from '@/lib/posts/site-access'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'

import { type Context, kindOf } from './old-entries'

/** What search needs to know about pages, many at a time. */

type ToShow = { type: string; fields: Record<string, unknown> | null }

/** egghead.io forwards the address of such a copy to the full course. */
export const isCopiedCourse = ({ type, fields }: ToShow) =>
	(type === 'course' || fields?.postType === 'course') &&
	typeof fields?.slug === 'string' &&
	LOOK_ALIKE_COURSES.has(fields.slug.toLowerCase())

/** Whether search may lead to it. The same rule as egghead.io's lists, without the copies. */
export function publicResource(
	row: (ToShow & { deletedAt: Date | null }) | null | undefined,
) {
	return (
		row && !row.deletedAt && isListedResource(row.fields ?? {}) && !isCopiedCourse(row)
	)
}

/** The courses egghead.io shows each of these lessons in, the main one first. */
export async function parentCourses(ids: string[]) {
	if (!ids.length) return new Map<string, never>()
	const links = await db.query.contentResourceResource.findMany({
		where: and(
			inArray(contentResourceResource.resourceId, ids),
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
	return new Map(
		[...Map.groupBy(links, ({ resourceId }) => resourceId)].map(
			([id, edges]) => [id, coursesFrom(edges)] as const,
		),
	)
}

type Course = typeof contentResource.$inferSelect
type CourseLink = {
	position: number
	resourceOf: (Course & { resourceOf: { position: number; resourceOf: Course | null }[] }) | null
}

function coursesFrom(edges: CourseLink[]) {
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
				!parent ||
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
 * The rows with what search says about them. Avoid getPost's version initialization
 * and its stripping of publication and access metadata. Only select the public
 * name from the creator.
 */
export async function searchRows(ids: string[]) {
	return db.query.contentResource.findMany({
		where: inArray(contentResource.id, ids),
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

export type SearchRow = Awaited<ReturnType<typeof searchRows>>[number]

/** What an entry says besides the row itself, for each of these. */
export async function searchContexts(rows: SearchRow[]) {
	const lessons = rows.filter((row) => kindOf(row.fields) === 'lesson').map(({ id }) => id)
	const [courses, access, durations] = await Promise.all([
		parentCourses(lessons),
		siteAccess(rows),
		videoDurations(lessons),
	])
	return (id: string): Context => ({
		access: access.get(id),
		courses: courses.get(id) ?? [],
		duration: durations.get(id),
	})
}

/** Only that: a video's row can hold a long transcript. */
async function videoDurations(ids: string[]) {
	if (!ids.length) return new Map<string, number>()
	const videos = await db
		.select({
			lesson: contentResourceResource.resourceOfId,
			duration: sql<
				string | null
			>`CAST(JSON_EXTRACT(${contentResource.fields}, '$.duration') AS CHAR)`,
		})
		.from(contentResourceResource)
		.innerJoin(contentResource, eq(contentResource.id, contentResourceResource.resourceId))
		.where(
			and(
				inArray(contentResourceResource.resourceOfId, ids),
				isNull(contentResourceResource.deletedAt),
				eq(contentResource.type, 'videoResource'),
				isNull(contentResource.deletedAt),
			),
		)
	return new Map(
		videos.toReversed().flatMap(({ lesson, duration }) => {
			// As JSON, so a text of digits still has its quotes, and isn't one.
			const seconds = Number(duration ?? undefined)
			return Number.isFinite(seconds) ? [[lesson, seconds] as const] : []
		}),
	)
}
