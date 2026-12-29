import 'server-only'

import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { getServerAuthSession } from '@/server/auth'
import { inArray } from 'drizzle-orm'

import {
	assertManagedStructureMoves,
	assertManagedStructureRow,
	StructureWriteError,
	structureMoveIds,
	type StructureMove,
} from './structure-write-policy'

/**
 * Loads every row a position batch touches and refuses the whole batch unless
 * the signed-in caller can manage each one. Call before any write. Returns the
 * rows by id.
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
	if (!ids.length) return new Map<string, never>()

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
	return new Map(rows.map((row) => [row.id, row]))
}

/**
 * Loads stored rows by id and refuses unless the signed-in caller can manage
 * every one (missing or deleted rows refuse too). Returns the rows by id and
 * the caller's user id. Used for playlist adds and removals, which touch a
 * parent and an item like a move does.
 * @example
 * `const { rows } = await requireManagedStructureRows([parentId, itemId])`
 */
export async function requireManagedStructureRows(ids: readonly string[]) {
	const { session, ability } = await getServerAuthSession()
	const userId = session?.user?.id
	if (!userId) {
		throw new StructureWriteError('Unauthorized', 'FORBIDDEN')
	}

	const found = ids.length
		? await db.query.contentResource.findMany({
				where: inArray(contentResource.id, [...ids]),
			})
		: []
	const rows = new Map(found.map((row) => [row.id, { ...row, resources: null }]))
	for (const id of ids) {
		assertManagedStructureRow(ability, rows.get(id))
	}
	return { rows, userId, ability }
}
