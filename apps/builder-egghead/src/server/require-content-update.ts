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

export type StoredContentRow =
	| { status: 'missing' }
	| { status: 'unparseable' }
	| { status: 'found'; row: ContentResource }

/**
 * Loads one content row by id, parsed into the shape the ability rules check.
 * Keeps "no such row" apart from "a row exists but doesn't parse", so a caller
 * that creates on a missing id can still refuse a row it can't check.
 */
export async function loadContentRow(id: string): Promise<StoredContentRow> {
	const row = await db.query.contentResource.findFirst({
		where: eq(contentResource.id, id),
	})
	if (!row) return { status: 'missing' }
	const parsed = ContentResourceSchema.safeParse(row)
	return parsed.success
		? { status: 'found', row: parsed.data }
		: { status: 'unparseable' }
}

/**
 * Loads one content row by id. Returns null when it doesn't exist or doesn't
 * parse, so callers that refuse on null fail closed.
 */
export async function findContentRow(
	id: string,
): Promise<ContentResource | null> {
	const stored = await loadContentRow(id)
	return stored.status === 'found' ? stored.row : null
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
