import 'server-only'

import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { PostSchema } from '@/lib/posts'
import { createNewPostVersion } from '@/lib/posts-version-query'
import { eq } from 'drizzle-orm'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

function isDeadlock(error: unknown) {
	// mysql2 exposes the number directly. PlanetScale includes it in the message.
	return error instanceof Error && (
		('errno' in error && error.errno === 1213) ||
		/\(errno 1213\)/.test(error.message)
	)
}

/**
 * Puts these fields over the stored ones. The adapter's
 * `updateContentResourceFields` does the same without a lock, so of two saves at
 * the same moment the later one could put back what the other had just changed. A
 * field that both of them send still goes to the later one.
 */
export async function savePostFields(
	id: string,
	fields: Record<string, unknown>,
	local?: {
		updatedById: string
		publicationFields: (
			row: typeof contentResource.$inferSelect,
		) => Record<string, unknown>
	},
) {
	const save = async (tx: Transaction) => {
		const [row] = await tx
			.select()
			.from(contentResource)
			.where(eq(contentResource.id, id))
			.for('update')
		if (!row) throw new Error(`Post with id ${id} not found.`)
		// Decide what can be published while we still hold the row lock.
		const publication = local?.publicationFields(row)
		const merged = { ...row.fields, ...fields, ...publication }
		let parentVersionId = row.currentVersionId
		if (local && !parentVersionId) {
			const original = PostSchema.parse(row)
			await createNewPostVersion(original, row.createdById, tx)
			if (!original.currentVersionId) throw new Error('Missing original post version')
			parentVersionId = original.currentVersionId
		}
		await tx
			.update(contentResource)
			.set({ fields: merged })
			.where(eq(contentResource.id, id))
		// After commit another save may already have replaced this text.
		if (local) {
			const edit = PostSchema.parse({
				...row,
				fields: merged,
				currentVersionId: parentVersionId,
			})
			await createNewPostVersion(edit, local.updatedById, tx)
		}
	}

	try {
		await db.transaction(save)
	} catch (error) {
		// A first read can lock the version before the post. If MySQL
		// rolls our save back, take a fresh lock and check publication again.
		if (!local || !isDeadlock(error)) throw error
		await db.transaction(save)
	}
}
