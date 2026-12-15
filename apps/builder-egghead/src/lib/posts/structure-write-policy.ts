import { subject } from '@casl/ability'
import type { AppAbility } from '@/ability'

import type { ContentResource } from '@coursebuilder/core/schemas'

/**
 * Structure-write checks ported from course-builder #1261 (sec-113) for
 * sec-20261214-041. Every source parent, destination parent and moved row in a
 * batch must be a live stored row the caller can manage, before any write.
 */

// The builder's CASL subjects take a whole ContentResource.
export type StructureRow = ContentResource
export type StructureMove = {
	currentParentResourceId: string
	parentResourceId: string
	resourceId: string
	children?: StructureMove[]
}

export class StructureWriteError extends Error {
	constructor(
		message: 'Unauthorized' | 'Content row not found',
		readonly code: 'FORBIDDEN' | 'NOT_FOUND',
	) {
		super(message)
		this.name = 'StructureWriteError'
	}
}

/**
 * Refuses a missing, deleted or unmanageable row.
 * @example
 * `assertManagedStructureRow(ability, storedRow)`
 */
export function assertManagedStructureRow(
	ability: AppAbility,
	row: StructureRow | undefined,
) {
	if (!row || row.deletedAt || row.fields?.state === 'deleted') {
		throw new StructureWriteError('Content row not found', 'NOT_FOUND')
	}
	if (ability.cannot('manage', subject('Content', row))) {
		throw new StructureWriteError('Unauthorized', 'FORBIDDEN')
	}
}

/**
 * Every distinct row a batch touches, children included at any depth.
 * @example
 * `const ids = structureMoveIds([move])`
 */
export function structureMoveIds(moves: readonly StructureMove[]): string[] {
	const ids = new Set<string>()
	const visit = (move: StructureMove) => {
		ids.add(move.currentParentResourceId)
		ids.add(move.parentResourceId)
		ids.add(move.resourceId)
		for (const child of move.children ?? []) visit(child)
	}
	for (const move of moves) visit(move)
	return [...ids]
}

/**
 * Checks every source, destination and moved row before a batch can write.
 * @example
 * `assertManagedStructureMoves(ability, moves, storedRows)`
 */
export function assertManagedStructureMoves(
	ability: AppAbility,
	moves: readonly StructureMove[],
	rows: readonly StructureRow[],
) {
	const byId = new Map(rows.map((row) => [row.id, row]))
	for (const id of structureMoveIds(moves)) {
		assertManagedStructureRow(ability, byId.get(id))
	}
}
