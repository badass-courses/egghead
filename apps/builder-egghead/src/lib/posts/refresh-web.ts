import 'server-only'

import { db } from '@/db'
import { contentResource, contentResourceResource } from '@/db/schema'
import {
	contentRefreshes,
	contentRefreshKey,
	sendContentRefresh,
} from '@egghead/core/content-refresh'
import { and, inArray, notInArray, sql } from 'drizzle-orm'
import { after } from 'next/server'

/**
 * egghead.io keeps its pages for an hour or longer. After a save, this tells it
 * which ones to make again (/api/content-refresh on web).
 */

// Only the live builder writes what egghead.io shows.
const live = () => process.env.VERCEL_ENV === 'production'

/** These have no page of their own. A video's or a section's posts do. */
const WITHOUT_PAGE = ['section', 'videoResource', 'raw-transcript']

/** Deleted rows and links count too: their pages are the ones that must go. */
async function linked(ids: string[], to: 'parents' | 'children') {
	if (!ids.length) return []
	const { resourceId, resourceOfId } = contentResourceResource
	const [known, wanted] =
		to === 'parents' ? [resourceId, resourceOfId] : [resourceOfId, resourceId]
	const edges = await db
		.select({ id: wanted })
		.from(contentResourceResource)
		.where(inArray(known, ids))
	return edges.map(({ id }) => id)
}

/**
 * The saved posts and every page that shows something of them. A course lists its
 * lessons, and a lesson has its course's address and title. A section can sit in
 * between, so both ways go two links far. For a video this finds its lesson.
 */
async function pagesOf(saved: string[]) {
	const parents = await linked(saved, 'parents')
	const children = await linked(saved, 'children')
	const all = new Set([
		...saved,
		...parents,
		...(await linked(parents, 'parents')),
		...children,
		...(await linked(children, 'children')),
	])
	if (!all.size) return []
	return db
		.select({
			id: contentResource.id,
			// Only the address: a video's fields hold its whole transcript.
			slug: sql<
				string | null
			>`json_unquote(json_extract(${contentResource.fields}, '$.slug'))`,
		})
		.from(contentResource)
		.where(
			and(
				inArray(contentResource.id, [...all]),
				notInArray(contentResource.type, WITHOUT_PAGE),
			),
		)
}

/**
 * For a delete that removes the row and its links: nothing finds these pages
 * afterwards. Read them first and pass them to `refreshWeb` once it's done.
 */
export async function pagesBeforeDelete(id: string) {
	if (!live()) return []
	try {
		return await pagesOf([id])
	} catch {
		// The delete itself goes on.
		failed()
		return []
	}
}

type Pages = Awaited<ReturnType<typeof pagesOf>>

/** How many requests it took, and how many of them egghead.io didn't take. */
export async function refreshWebNow(
	saved: string[],
	oldSlugs: string[] = [],
	deleted: Pages = [],
) {
	if (!live()) return { requests: 0, missed: 0 }
	const key = contentRefreshKey(process.env.SUBSCRIPTION_BUILDER_HMAC_KEY)
	// Not quietly: without it, no save would reach egghead.io.
	if (!key) throw new Error('SUBSCRIPTION_BUILDER_HMAC_KEY is missing or malformed')
	const pages = [...deleted, ...(await pagesOf(saved))]
	const requests = contentRefreshes(
		pages.map(({ id }) => id),
		[...oldSlugs, ...pages.flatMap(({ slug }) => slug ?? [])],
	)
	const taken = await Promise.all(
		requests.map((request) => sendContentRefresh(request, key)),
	)
	return { requests: requests.length, missed: taken.filter((ok) => !ok).length }
}

/** A long course takes several requests, so this says if only a part is missing. */
const failed = (counts = {}) =>
	console.error(
		JSON.stringify({ event: 'builder_web_refresh_failed', ...counts }),
	)

/**
 * Call this once per save, after the write is committed, with the ids of what was
 * saved. An address the post no longer has must be passed too, and the pages of a
 * row that is gone (`pagesBeforeDelete`). It runs after the
 * answer, so a save never waits for egghead.io and never fails because of it.
 */
export function refreshWeb(
	saved: string[],
	oldSlugs: string[] = [],
	deleted: Pages = [],
) {
	if (!live()) return
	try {
		after(async () => {
			try {
				const result = await refreshWebNow(saved, oldSlugs, deleted)
				if (result.missed) failed(result)
			} catch {
				failed()
			}
		})
	} catch {
		// Outside a request there is no "after the answer".
		failed()
	}
}
