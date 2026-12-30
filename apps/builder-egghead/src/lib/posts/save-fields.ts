import 'server-only'

import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { PostSchema } from '@/lib/posts'
import { createNewPostVersion } from '@/lib/posts-version-query'
import { trackCoursePublication } from './site-access'
import { recordPostWrite } from './post-audit'
import { replacePostVideo, requireLessonVideo } from './post-video'
import { eq } from 'drizzle-orm'
import type { ContentAudit } from '@egghead/core/content'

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
	editOptions: {
		updatedById: string
		audit?: ContentAudit
		videoResourceId?: string
		publishing: boolean
		checkCourseAccess?: boolean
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
		const publication = editOptions.publicationFields(row)
		if (editOptions.videoResourceId) await replacePostVideo(tx, id, editOptions.videoResourceId)
		const merged: Record<string, unknown> = {
			...row.fields,
			...fields,
			...publication,
			...recordPostWrite(row.fields, editOptions.audit),
		}
		// The site reads sources on the lesson before the linked video.
		// An explicit replacement makes the new link the playback source.
		if (editOptions.videoResourceId && (row.fields?.postType ?? 'lesson') === 'lesson') {
			delete merged.muxPlaybackId
			delete merged.currentVideoHlsUrl
			delete merged.currentVideoDashUrl
			delete merged.videoUrl
		}
		if (
			editOptions.audit &&
			(editOptions.publishing || editOptions.videoResourceId) &&
			merged.state === 'published' &&
			(merged.postType ?? 'lesson') === 'lesson'
		)
			await requireLessonVideo(tx, id, merged.muxPlaybackId)
		const compare = editOptions.checkCourseAccess && row.fields?.postType === 'course'
			? await trackCoursePublication(tx, id)
			: undefined
		const original = PostSchema.parse(row)
		await createNewPostVersion(original, row.createdById, tx)
		if (!original.currentVersionId) throw new Error('Missing original post version')
		await tx
			.update(contentResource)
			.set({ fields: merged })
			.where(eq(contentResource.id, id))
		// After commit another save may already have replaced this text.
		const edit = PostSchema.parse({
			...row,
			fields: merged,
			currentVersionId: original.currentVersionId,
		})
		await createNewPostVersion(edit, editOptions.updatedById, tx)
		if (compare) return (await compare()).changes
	}

	try {
		return await db.transaction(save)
	} catch (error) {
		// A first read can lock the version before the post. If MySQL
		// rolls our save back, take a fresh lock and check publication again.
		if (!isDeadlock(error)) throw error
		return await db.transaction(save)
	}
}
