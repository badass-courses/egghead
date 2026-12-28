import 'server-only'

import type { AppAbility } from '@/ability'
import { db } from '@/db'
import { contentResource } from '@/db/schema'
import {
	Post,
	PostAccessSchema,
	PostStateSchema,
	PostTypeSchema,
	PostUpdate,
	PostVisibilitySchema,
} from '@/lib/posts'
import { subject } from '@casl/ability'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

/**
 * What a client may change on a post (sec-20261214-041). A strict allowlist:
 * zod drops every other key, so server-owned fields always come from the
 * stored row. Server-owned: eggheadLessonId and eggheadPlaylistId (they pick
 * which live egghead.io lesson or playlist the save overwrites), slug (derived
 * from the title), primaryTagId (its own guarded tag actions) and any field
 * not listed here. No defaults: an omitted field keeps its stored value.
 */
export const ClientPostUpdateSchema = z.object({
	id: z.string(),
	fields: z.object({
		title: z.string().min(2).max(90),
		postType: PostTypeSchema.optional(),
		body: z.string().nullish(),
		description: z.string().nullish(),
		summary: z.string().nullish(),
		visibility: PostVisibilitySchema.optional(),
		access: PostAccessSchema.optional(),
		state: PostStateSchema.optional(),
		image: z.string().nullish(),
		ogImage: z.string().nullish(),
		github: z.string().nullish(),
		gitpod: z.string().nullish(),
	}),
	videoResourceId: z.string().nullish(),
})
export type ClientPostUpdate = z.infer<typeof ClientPostUpdateSchema>

/**
 * A caller-chosen videoResourceId sets the legacy HLS url, so it is kept only
 * when the video is already attached to this post or the caller can update
 * that video resource. Otherwise the stored attachment wins.
 */
async function trustedVideoResourceId(
	currentPost: Post,
	requested: string | null | undefined,
	ability: AppAbility,
): Promise<string | undefined> {
	if (!requested) return undefined

	const attached = currentPost.resources?.some(
		(edge) =>
			edge.resourceId === requested &&
			edge.resource.type === 'videoResource',
	)
	if (attached) return requested

	const video = await db.query.contentResource.findFirst({
		where: and(
			eq(contentResource.id, requested),
			eq(contentResource.type, 'videoResource'),
		),
	})
	if (
		video &&
		ability.can('update', subject('Content', { ...video, resources: null }))
	) {
		return requested
	}

	console.warn(
		JSON.stringify({
			event: 'post_update_video_resource_ignored',
			postId: currentPost.id,
		}),
	)
	return undefined
}

/**
 * The access chosen by a caller that sends no choice of its own (`PUT /api/posts`):
 * one that isn't what applies on egghead.io, which is what `getPost` answers. A
 * whole old copy sent back counts as one too, as it does for every other field.
 */
export const sentAccess = (currentPost: Post, { fields }: ClientPostUpdate) =>
	fields.access === currentPost.fields.access ? undefined : fields.access

/**
 * Builds the update the writer may trust: allowlisted client fields over the
 * stored values, the stored id, and a vetted videoResourceId.
 */
export async function trustedPostUpdate(
	currentPost: Post,
	update: ClientPostUpdate,
	ability: AppAbility,
): Promise<PostUpdate> {
	const stored = currentPost.fields
	return {
		id: currentPost.id,
		fields: {
			...update.fields,
			postType: update.fields.postType ?? stored.postType,
			visibility: update.fields.visibility ?? stored.visibility,
			access: update.fields.access ?? stored.access,
			state: update.fields.state ?? stored.state,
		},
		videoResourceId: await trustedVideoResourceId(
			currentPost,
			update.videoResourceId,
			ability,
		),
	}
}
