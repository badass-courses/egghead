import 'server-only'

import type { db } from '@/db'
import { contentResourceResource } from '@/db/schema'
import { and, eq } from 'drizzle-orm'
import { usesCourseBuilderPosts } from '../posts-new-query'
import { requireStagedIndex } from './write-internal'
import type { positionInputItem } from './position-input'

export type CourseTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export class StructurePaused extends Error {}

export function courseBuilderStructure() {
	if (process.env.BUILDER_STRUCTURE_PAUSED === 'true')
		throw new StructurePaused('Structure writes paused')
	const local = usesCourseBuilderPosts()
	if (local) requireStagedIndex()
	return local
}

// Both callers check the parent and child before changing a link.
function link(parent: string, child: string) {
	return and(
		eq(contentResourceResource.resourceOfId, parent),
		eq(contentResourceResource.resourceId, child),
	)
}

export function removeLink(tx: CourseTransaction | typeof db, parent: string, child: string) {
	return tx.delete(contentResourceResource).where(link(parent, child))
}

export function moveLink(tx: CourseTransaction | typeof db, move: positionInputItem) {
	return tx
		.update(contentResourceResource)
		.set({ position: move.position, resourceOfId: move.parentResourceId })
		.where(link(move.currentParentResourceId, move.resourceId))
}

export function addLink(
	tx: CourseTransaction,
	resourceOfId: string,
	resourceId: string,
	position: number,
	restore: boolean,
) {
	if (restore)
		return tx
			.update(contentResourceResource)
			.set({ position, deletedAt: null })
			.where(link(resourceOfId, resourceId))
	return tx.insert(contentResourceResource).values({ resourceOfId, resourceId, position })
}
