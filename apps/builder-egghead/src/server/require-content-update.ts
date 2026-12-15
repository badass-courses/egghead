import 'server-only'

import type { AppAbility } from '@/ability'
import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { getServerAuthSession } from '@/server/auth'
import { subject } from '@casl/ability'
import { eq } from 'drizzle-orm'

import {
	ContentResourceSchema,
	type ContentResource,
} from '@coursebuilder/core/schemas/content-resource-schema'

/**
 * Loads one content row by id, parsed into the shape the ability rules check.
 * Returns null when it doesn't exist or doesn't parse, so callers fail closed.
 */
export async function findContentRow(
	id: string,
): Promise<ContentResource | null> {
	const row = await db.query.contentResource.findFirst({
		where: eq(contentResource.id, id),
	})
	if (!row) return null
	const parsed = ContentResourceSchema.safeParse(row)
	return parsed.success ? parsed.data : null
}

/**
 * True when this ability may update this stored row. The check runs against the
 * row's own fields (createdById), not just the Content type, so a contributor
 * can update only what they created and an admin can update anything.
 */
export function canUpdateContentRow(
	ability: AppAbility,
	row: ContentResource,
) {
	return ability.can('update', subject('Content', { ...row }))
}

/**
 * Guard for writes to one stored content row (sec-20261214-041): the caller
 * must be signed in and allowed to update that row. Throws before any write.
 * A missing row is refused the same way, so callers can't probe ids.
 */
export async function requireCanUpdateContent(resourceId: string) {
	const { session, ability } = await getServerAuthSession()
	const userId = session?.user?.id

	if (!userId) {
		throw new Error('Unauthorized')
	}

	const resource = await findContentRow(resourceId)

	if (!resource || !canUpdateContentRow(ability, resource)) {
		throw new Error('Unauthorized')
	}

	return { session, ability, userId, resource }
}
