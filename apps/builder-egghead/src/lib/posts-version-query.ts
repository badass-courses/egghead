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

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export async function createNewPostVersion(
	post: Post | null,
	createdById?: string,
	tx?: Transaction,
) {
	if (!post) return null
	const connection = tx ?? db
	const contentHash = generateContentHash(post)
	const versionId = `version~${contentHash}`
	const matchesPointer = tx && post.currentVersionId === versionId

	// The pointer can still match the text after the version row is gone.
	const existingVersion = await connection.query.contentResourceVersion.findFirst({
		where: eq(contentResourceVersionTable.id, versionId),
		columns: { id: true },
	})

	if (existingVersion) {
		if (matchesPointer) return post
		// If this exact version already exists, just update the current version pointer
		await connection
			.update(contentResource)
			.set({ currentVersionId: versionId })
			.where(eq(contentResource.id, post.id))
		post.currentVersionId = versionId
		return post
	}

	const insert = async (trx: Transaction) => {
		await trx.insert(contentResourceVersionTable).values({
			id: versionId,
			resourceId: post.id,
			parentVersionId: matchesPointer ? null : post.currentVersionId,
			versionNumber: (await getLatestVersionNumber(post.id, connection)) + 1,
			fields: { ...post.fields },
			createdAt: new Date(),
			createdById: createdById || post.createdById,
		})
		post.currentVersionId = versionId
		await trx
			.update(contentResource)
			.set({ currentVersionId: versionId })
			.where(eq(contentResource.id, post.id))
	}

	try {
		if (tx) await insert(tx)
		else await db.transaction(insert)
	} catch (error) {
		if (!isDuplicateVersion(error, versionId)) throw error
		// Another load of this post created the same version after the check
		// above. Its transaction also moved the pointer, so there is nothing
		// left to write. A row that belongs to another post is a real error.
		const created = await connection.query.contentResourceVersion.findFirst({
			where: eq(contentResourceVersionTable.id, versionId),
		})
		if (created?.resourceId !== post.id) throw error
		post.currentVersionId = versionId
	}
	return post
}

export async function getLatestVersionNumber(
	postId: string,
	connection: Transaction | typeof db = db,
): Promise<number> {
	const latestVersion = await connection.query.contentResourceVersion.findFirst({
		where: eq(contentResourceVersionTable.resourceId, postId),
		orderBy: desc(contentResourceVersionTable.versionNumber),
	})
	return latestVersion ? latestVersion.versionNumber : 0
}
