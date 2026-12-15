import 'server-only'

import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { getServerAuthSession } from '@/server/auth'
import { inArray } from 'drizzle-orm'

import {
	assertManagedStructureMoves,
	StructureWriteError,
	structureMoveIds,
	type StructureMove,
} from './structure-write-policy'

/**
 * Loads every row a position batch touches and refuses the whole batch unless
 * the signed-in caller can manage each one. Call before any write.
 * @example
 * `await requireManagedStructureMoves(input)`
 */
export async function requireManagedStructureMoves(
	moves: readonly StructureMove[],
) {
	const { session, ability } = await getServerAuthSession()
	if (!session?.user) {
		throw new StructureWriteError('Unauthorized', 'FORBIDDEN')
	}

	const ids = structureMoveIds(moves)
	if (!ids.length) return

	const rows = await db.query.contentResource.findMany({
		where: inArray(contentResource.id, ids),
	})
	// A bare row has no loaded child edges; say so instead of casting, so the
	// CASL subject is a complete ContentResource.
	assertManagedStructureMoves(
		ability,
		moves,
		rows.map((row) => ({ ...row, resources: null })),
	)
}
