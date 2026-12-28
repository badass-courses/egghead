import 'server-only'

import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { eq } from 'drizzle-orm'

/**
 * Puts these fields over the stored ones. The adapter's
 * `updateContentResourceFields` does the same without a lock, so of two saves at
 * the same moment the later one could put back what the other had just changed. A
 * field that both of them send still goes to the later one.
 */
export async function savePostFields(id: string, fields: Record<string, unknown>) {
	await db.transaction(async (tx) => {
		const [row] = await tx
			.select()
			.from(contentResource)
			.where(eq(contentResource.id, id))
			.for('update')
		if (!row) throw new Error(`Post with id ${id} not found.`)
		await tx
			.update(contentResource)
			.set({ fields: { ...row.fields, ...fields } })
			.where(eq(contentResource.id, id))
	})
}
