import { subject } from '@casl/ability'
import type { AppAbility } from '@/ability'

import type { ContentResource } from '@coursebuilder/core/schemas'

export type StructureRow = ContentResource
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
