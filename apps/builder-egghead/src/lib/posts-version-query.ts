import { db } from '@/db'
import {
	contentResource,
	contentResourceVersion as contentResourceVersionTable,
} from '@/db/schema'
import { Post } from '@/lib/posts'
import { desc, eq } from 'drizzle-orm'

import { generateContentHash } from './posts'

/**
 * True only for a primary-key collision on this exact version id. MySQL cuts
 * the value it reports to 64 characters.
 */
export function isDuplicateVersion(error: unknown, versionId: string) {
	if (!(error instanceof Error)) return false
	const [, entry, key] =
		/Duplicate entry '([^']*)' for key '([^']*)'/.exec(error.message) ?? []
	return (
		entry === versionId.slice(0, 64) &&
		(key === 'PRIMARY' || !!key?.endsWith('ContentResourceVersion.PRIMARY'))
	)
}

export async function createNewPostVersion(
	post: Post | null,
	createdById?: string,
) {
	if (!post) return null
	const contentHash = generateContentHash(post)
	const versionId = `version~${contentHash}`

	// Check if this version already exists
	const existingVersion = await db.query.contentResourceVersion.findFirst({
		where: eq(contentResourceVersionTable.id, versionId),
	})

	if (existingVersion) {
		// If this exact version already exists, just update the current version pointer
		await db
			.update(contentResource)
			.set({ currentVersionId: versionId })
			.where(eq(contentResource.id, post.id))
		return post
	}

	// If it's a new version, create it
	try {
		await db.transaction(async (trx) => {
			await trx.insert(contentResourceVersionTable).values({
				id: versionId,
				resourceId: post.id,
				parentVersionId: post.currentVersionId,
				versionNumber: (await getLatestVersionNumber(post.id)) + 1,
				fields: {
					...post.fields,
				},
				createdAt: new Date(),
				createdById: createdById ? createdById : post.createdById,
			})

			post.currentVersionId = versionId

			await trx
				.update(contentResource)
				.set({ currentVersionId: versionId })
				.where(eq(contentResource.id, post.id))
		})
	} catch (error) {
		if (!isDuplicateVersion(error, versionId)) throw error
		// Another load of this post created the same version after the check
		// above. Its transaction also moved the pointer, so there is nothing
		// left to write. A row that belongs to another post is a real error.
		const created = await db.query.contentResourceVersion.findFirst({
			where: eq(contentResourceVersionTable.id, versionId),
		})
		if (created?.resourceId !== post.id) throw error
		post.currentVersionId = versionId
	}
	return post
}

export async function getLatestVersionNumber(postId: string): Promise<number> {
	const latestVersion = await db.query.contentResourceVersion.findFirst({
		where: eq(contentResourceVersionTable.resourceId, postId),
		orderBy: desc(contentResourceVersionTable.versionNumber),
	})
	return latestVersion ? latestVersion.versionNumber : 0
}
