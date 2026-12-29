import 'server-only'

import type { AppAbility } from '@/ability'
import { db } from '@/db'
import { contentResource, contentResourceResource } from '@/db/schema'
import { subject } from '@casl/ability'
import { and, eq, inArray } from 'drizzle-orm'

import { getUniqueFilename } from '@coursebuilder/utils/get-unique-filename'

/**
 * Who may touch a video (sec-20261214-041). A video's transcript and captions
 * belong to the posts it sits under, so the two rules lean on each other:
 *
 * - Attaching a video to anything needs update on the stored video row and on
 *   every post it already sits under. A contributor can't pull another
 *   author's video under their own post.
 * - Saving a transcript needs at least one parent post and update on every
 *   one. A legacy row linked under two authors' posts fails closed; an admin
 *   can still save it.
 *
 * Parents come only from stored `contentResourceResource` edges, and only
 * `post` rows count: a non-post parent the caller owns grants nothing.
 */

type StoredRow = typeof contentResource.$inferSelect

const canUpdateRow = (ability: AppAbility, row: StoredRow) =>
	ability.can('update', subject('Content', { ...row, resources: null }))

/** The stored `videoResource` row with this id, or undefined. */
export async function findStoredVideo(videoResourceId: string) {
	return db.query.contentResource.findFirst({
		where: and(
			eq(contentResource.id, videoResourceId),
			eq(contentResource.type, 'videoResource'),
		),
	})
}

/** The stored `post` rows this video sits under, found from its edges. */
export async function findStoredParentPosts(videoResourceId: string) {
	const edges = await db.query.contentResourceResource.findMany({
		where: eq(contentResourceResource.resourceId, videoResourceId),
	})
	const parentIds = [...new Set(edges.map((edge) => edge.resourceOfId))]
	if (!parentIds.length) return []
	const parents = await db.query.contentResource.findMany({
		where: and(
			inArray(contentResource.id, parentIds),
			eq(contentResource.type, 'post'),
		),
	})
	// Filtered in the query and again here: only post rows own a video.
	return parents.filter((parent) => parent.type === 'post')
}

/**
 * True when the caller may edit this video's transcript: it has at least one
 * parent post and the caller can update every one.
 */
export function canEditVideoThroughPosts(
	ability: AppAbility,
	parentPosts: readonly StoredRow[],
) {
	return (
		parentPosts.length > 0 &&
		parentPosts.every((post) => canUpdateRow(ability, post))
	)
}

/**
 * True when the caller may attach this video somewhere: it is a stored
 * `videoResource` they can update, and they can update every post it already
 * sits under.
 */
export async function canAttachVideo(
	ability: AppAbility,
	videoResourceId: string,
	options?: { requireLive: boolean },
) {
	const video = await findStoredVideo(videoResourceId)
	if (!video || (options?.requireLive && video.deletedAt) || !canUpdateRow(ability, video)) return false
	const parentPosts = await findStoredParentPosts(video.id)
	return parentPosts.every((post) => canUpdateRow(ability, post))
}

/**
 * The id for a freshly uploaded video, chosen here and never by the client.
 * The upload handler (`@coursebuilder/video-processing` video-uploaded) uses
 * this as the row id, and on a duplicate id it falls back to the existing row
 * and links that under the upload's parent, so a client-chosen name could
 * attach someone else's video (sec-20261214-041). The original name stays as
 * the title.
 */
export function newUploadedVideoId(originalName: string | undefined) {
	return getUniqueFilename(originalName || 'untitled')
}

/**
 * True when the caller may upload a video under this parent: the upload
 * handler detaches the parent's current video and links the new one, so it
 * needs update on the stored parent row.
 */
export async function canUploadVideoUnder(
	ability: AppAbility,
	parentResourceId: string,
) {
	const parent = await db.query.contentResource.findFirst({
		where: eq(contentResource.id, parentResourceId),
	})
	return Boolean(parent && canUpdateRow(ability, parent))
}

/** Throws `Unauthorized` unless {@link canAttachVideo}. Call before any write. */
export async function requireAttachableVideo(
	ability: AppAbility,
	videoResourceId: string,
) {
	if (!(await canAttachVideo(ability, videoResourceId))) {
		throw new Error('Unauthorized')
	}
}
