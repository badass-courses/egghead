import { revalidatePath, revalidateTag } from 'next/cache'
import { db } from '@/db'
import { eggheadPgQuery } from '@/db/eggheadPostgres'
import { contentResource, contentResourceResource } from '@/db/schema'
import { EggheadApiError } from '@/errors/egghead-api-error'
import { getServerAuthSession } from '@/server/auth'
import {
	requireCanManageResource,
	requireContentEditor,
} from '@/server/require-editor'
import { requireAttachableVideo } from '@/server/video-parent-access'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import { ContentResource } from '@coursebuilder/core/schemas'

import { EGGHEAD_API_V1_BASE_URL, getEggheadToken } from '../egghead'
import { updatePostInTypeSense } from '../typesense/post'
import {
	buildTracklistReorderQuery,
	PositionInputSchema,
} from './position-input'
import { getPost } from './read'
import {
	requireManagedStructureMoves,
	requireManagedStructureRows,
} from './structure-write-access'

// Simple CourseBuilderError implementation until properly imported
class CourseBuilderError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'CourseBuilderError'
	}
}

const AddResourceInputSchema = z.object({
	resource: z.object({ id: z.string().min(1) }),
	parentResourceId: z.string().min(1),
})

const PlaylistItemInputSchema = z.object({
	parentResourceId: z.string().min(1),
	resourceId: z.string().min(1),
	position: z.string().optional(),
})

/**
 * Parses a playlist add or removal, refuses unless the caller can manage both
 * the playlist post and the item (the positions policy), and reads the egghead
 * ids from the stored rows. The client never names egghead ids
 * (sec-20261214-041).
 */
async function requireManagedPlaylistItem(rawInput: unknown) {
	const input = PlaylistItemInputSchema.safeParse(rawInput)
	if (!input.success) {
		throw new Error('Invalid playlist item')
	}
	const { parentResourceId, resourceId, position } = input.data
	const { rows, userId } = await requireManagedStructureRows([
		parentResourceId,
		resourceId,
	])
	const eggheadPlaylistId = rows.get(parentResourceId)?.fields?.eggheadPlaylistId
	const eggheadLessonId = rows.get(resourceId)?.fields?.eggheadLessonId
	return {
		userId,
		position,
		eggheadPlaylistId: eggheadPlaylistId ? Number(eggheadPlaylistId) : null,
		eggheadLessonId: eggheadLessonId ? Number(eggheadLessonId) : null,
	}
}

/**
 * Adds a builder lesson to its course's Egghead playlist
 *
 * @param rawInput - { parentResourceId, resourceId, position? } builder row ids
 * @returns The response from the Egghead API, or null when either row has no
 * egghead id to sync
 * @throws {EggheadApiError} If the API returns an error
 * @throws {Error} If the user can't manage both rows
 */
export async function addEggheadLessonToPlaylist(rawInput: unknown) {
	try {
		const { session, ability } = await getServerAuthSession()

		if (!session?.user?.id || !ability.can('create', 'Content')) {
			throw new Error('Unauthorized')
		}

		const { userId, position, eggheadPlaylistId, eggheadLessonId } =
			await requireManagedPlaylistItem(rawInput)
		if (!eggheadPlaylistId || !eggheadLessonId) {
			return null
		}

		const eggheadToken = await getEggheadToken(userId)

		const response = await fetch(
			`${process.env.EGGHEAD_API_V1_BASE_URL}/playlists/${eggheadPlaylistId}/items/add`,
			{
				method: 'PUT',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${eggheadToken}`,
					'User-Agent': 'authjs',
				},
				body: JSON.stringify({
					tracklistable: {
						tracklistable_type: 'Lesson',
						tracklistable_id: eggheadLessonId,
						row_order_position: position || 'last',
					},
				}),
			},
		).then(async (res) => {
			if (!res.ok) {
				throw new EggheadApiError(res.statusText, res.status)
			}
			return await res.json()
		})

		return response
	} catch (error) {
		if (error instanceof Error && 'status' in error) {
			if (error.status === 304) {
				// Item already exists in playlist
				console.log('Lesson already exists in playlist')
			} else if (error.status === 403) {
				// Not authorized
				console.log('Not authorized to modify this playlist')
			}
		}
		throw error
	}
}

/**
 * Removes a post from a course post
 *
 * @param postId - The ID of the post to remove
 * @param resourceOfId - The ID of the course post
 * @returns The result of the operation
 * @throws {CourseBuilderError} If the course post or post ID is missing
 */
export const removePostFromCoursePost = async ({
	postId,
	resourceOfId,
}: {
	postId: string
	resourceOfId: string
}) => {
	if (!postId || !resourceOfId) {
		throw new Error('Missing post ID or course post ID')
	}

	await requireCanManageResource(resourceOfId)
	// The removed item must be manageable too, as for a move (sec-20261214-041).
	await requireManagedStructureRows([resourceOfId, postId])

	const result = await db
		.delete(contentResourceResource)
		.where(
			and(
				eq(contentResourceResource.resourceId, postId),
				eq(contentResourceResource.resourceOfId, resourceOfId),
			),
		)

	try {
		const post = await getPost(postId)
		const coursePost = await getPost(resourceOfId)

		if (
			coursePost?.fields?.postType === 'course' &&
			post?.fields?.postType === 'lesson' &&
			post?.fields?.eggheadLessonId &&
			coursePost?.fields?.eggheadPlaylistId
		) {
			await removeEggheadLessonFromPlaylist({
				parentResourceId: resourceOfId,
				resourceId: postId,
			})
		}
	} catch (e) {
		console.error('Error syncing with Egghead', e)
	}

	revalidateTag('posts', 'max')
	return result
}

/**
 * Removes a builder lesson from its course's Egghead playlist
 *
 * @param rawInput - { parentResourceId, resourceId } builder row ids
 * @returns The response from the Egghead API, or null when either row has no
 * egghead id to sync
 * @throws {EggheadApiError} If the API returns an error
 * @throws {Error} If the user can't manage both rows
 */
export async function removeEggheadLessonFromPlaylist(rawInput: unknown) {
	const { session, ability } = await getServerAuthSession()

	if (!session?.user?.id || !ability.can('create', 'Content')) {
		throw new Error('Unauthorized')
	}

	const { userId, eggheadPlaylistId, eggheadLessonId } =
		await requireManagedPlaylistItem(rawInput)
	if (!eggheadPlaylistId || !eggheadLessonId) {
		return null
	}

	const eggheadToken = await getEggheadToken(userId)

	try {
		const response = await fetch(
			`${process.env.EGGHEAD_API_V1_BASE_URL}/playlists/${eggheadPlaylistId}/items/remove`,
			{
				method: 'PUT',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${eggheadToken}`,
					'User-Agent': 'authjs',
				},
				body: JSON.stringify({
					tracklistable: {
						tracklistable_type: 'Lesson',
						tracklistable_id: eggheadLessonId,
					},
				}),
			},
		).then(async (res) => {
			if (!res.ok) {
				console.log('Error removing lesson from playlist', res)
				throw new EggheadApiError(res.statusText, res.status)
			}
			return await res.json()
		})

		return response
	} catch (error) {
		throw error
	}
}

/**
 * Adds a resource as a child to another resource
 *
 * @param resource - The resource to add
 * @param parentResourceId - The ID of the parent resource
 * @returns The newly created resource relationship
 * @throws {Error} If the parent workshop is not found
 */
export const addResourceToResource = async (rawInput: {
	resource: Pick<ContentResource, 'id'>
	parentResourceId: string
}) => {
	await requireContentEditor()
	// Only the ids are trusted; everything else is read from storage
	// (sec-20261214-041).
	const input = AddResourceInputSchema.safeParse(rawInput)
	if (!input.success) {
		throw new Error('Invalid resource link')
	}
	const { parentResourceId } = input.data
	const childId = input.data.resource.id

	await requireCanManageResource(parentResourceId)
	// The child must be the caller's to place, like a move; a video must also be
	// attachable, so nobody can pull another author's video under their post.
	const { rows, ability } = await requireManagedStructureRows([
		parentResourceId,
		childId,
	])
	const child = rows.get(childId)
	if (child?.type === 'videoResource') {
		await requireAttachableVideo(ability, childId)
	}

	const parentResource = await db.query.contentResource.findFirst({
		where: eq(contentResource.id, parentResourceId),
		with: {
			resources: true,
		},
	})

	if (!parentResource) {
		throw new Error(`Workshop with id ${parentResourceId} not found`)
	}

	await db.insert(contentResourceResource).values({
		resourceOfId: parentResource.id,
		resourceId: childId,
		position: parentResource.resources.length,
	})

	const resourceResource = db.query.contentResourceResource.findFirst({
		where: and(
			eq(contentResourceResource.resourceOfId, parentResource.id),
			eq(contentResourceResource.resourceId, childId),
		),
		with: {
			resource: true,
		},
	})

	if (child?.fields?.postType === 'lesson') {
		await updatePostInTypeSense(String(child.fields?.eggheadLessonId), {
			belongs_to_resource: parentResource.fields?.eggheadPlaylistId,
			resources: [
				{
					id: parentResource.id,
					title: parentResource.fields?.title,
					slug: parentResource.fields?.slug,
					eggheadPlaylistId: parentResource.fields?.eggheadPlaylistId,
				},
			],
		})
	}

	return resourceResource
}

/**
 * Updates the position of a resource within a parent resource
 *
 * @param currentParentResourceId - The current parent resource ID
 * @param parentResourceId - The target parent resource ID
 * @param resourceId - The ID of the resource to update
 * @param position - The new position for the resource
 * @returns The result of the update operation
 */
export const updateResourcePosition = async ({
	currentParentResourceId,
	parentResourceId,
	resourceId,
	position,
}: {
	currentParentResourceId: string
	parentResourceId: string
	resourceId: string
	position: number
}) => {
	// Same per-row check as updateResourcePositions (sec-20261214-041).
	await requireManagedStructureMoves([
		{ currentParentResourceId, parentResourceId, resourceId },
	])

	const result = await db
		.update(contentResourceResource)
		.set({ position, resourceOfId: parentResourceId })
		.where(
			and(
				eq(contentResourceResource.resourceOfId, currentParentResourceId),
				eq(contentResourceResource.resourceId, resourceId),
			),
		)

	revalidateTag('posts', 'max')

	return result
}

export type { positionInputItem } from './position-input'

/**
 * Reorders items in an Egghead playlist
 *
 * @param input - Array of resource IDs and positions
 * @param currentParentResourceId - The ID of the parent resource
 * @returns True if successful, null if no playlist ID is found
 */
async function reorderEggheadPlaylistItems(
	input: { resourceId: string; position: number }[],
	currentParentResourceId: string,
) {
	const currentParentResourcePost = await getPost(currentParentResourceId)
	const eggheadPlaylistId = currentParentResourcePost?.fields?.eggheadPlaylistId

	if (!eggheadPlaylistId) {
		return null
	}

	const tracklistAttributes = await Promise.all(
		input.map(async (item) => {
			const resource = await db.query.contentResource.findFirst({
				where: eq(contentResource.id, item.resourceId),
			})
			return {
				tracklistable_type: resource?.fields?.postType,
				tracklistable_id: resource?.fields?.eggheadLessonId,
				row_order_position: item.position,
			}
		}),
	)

	// Update each tracklist item's position in the playlist
	await Promise.all(
		tracklistAttributes.map((item) => {
			const { sql, params } = buildTracklistReorderQuery({
				rowOrder: item.row_order_position,
				tracklistableId: item.tracklistable_id,
				playlistId: eggheadPlaylistId,
			})
			return eggheadPgQuery(sql, params)
		}),
	)

	return true
}

/**
 * Updates positions of multiple resources, syncing with Egghead
 *
 * @param input - Array of position input items
 * @returns The response from reordering Egghead playlist items
 * @throws {Error} If the user is not authorized
 */
export const updateResourcePositions = async (rawInput: unknown) => {
	const { session, ability } = await getServerAuthSession()

	if (!session?.user?.id || !ability.can('create', 'Content')) {
		throw new Error('Unauthorized')
	}

	const input = PositionInputSchema.parse(rawInput)

	// Both parents are caller-chosen, so the type-level check above is not
	// enough: every source parent, destination parent and moved row, children
	// included, must be a stored row this caller can manage. One refusal stops
	// the whole batch before any write (course-builder #1261, sec-20261214-041).
	await requireManagedStructureMoves(input)

	const result = await db.transaction(async (trx) => {
		for (const {
			currentParentResourceId,
			parentResourceId,
			resourceId,
			position,
			children,
		} of input) {
			await trx
				.update(contentResourceResource)
				.set({ position, resourceOfId: parentResourceId })
				.where(
					and(
						eq(contentResourceResource.resourceOfId, currentParentResourceId),
						eq(contentResourceResource.resourceId, resourceId),
					),
				)
			for (const child of children || []) {
				await trx
					.update(contentResourceResource)
					.set({
						position: child.position,
						resourceOfId: child.parentResourceId,
					})
					.where(
						and(
							eq(
								contentResourceResource.resourceOfId,
								child.currentParentResourceId,
							),
							eq(contentResourceResource.resourceId, child.resourceId),
						),
					)
			}
		}
	})

	const response = await reorderEggheadPlaylistItems(
		input,
		input?.[0]?.currentParentResourceId ?? '',
	)

	return response
}

/**
 * Removes a section from a course and handles revalidation of paths
 *
 * @param sectionId - The ID of the section to remove
 * @param pathToRevalidate - The path to revalidate after removal
 * @returns The result of removing the section from its parent
 */
export async function removeSection(
	sectionId: string,
	pathToRevalidate: string,
) {
	const { resource } = await requireCanManageResource(sectionId)
	if (resource.type !== 'section') {
		throw new Error('Only sections can be removed here')
	}

	await db.delete(contentResource).where(eq(contentResource.id, sectionId))

	revalidatePath(pathToRevalidate)
	return await db
		.delete(contentResourceResource)
		.where(eq(contentResourceResource.resourceId, sectionId))
}
