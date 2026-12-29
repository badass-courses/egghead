import { db } from '@/db'
import {
	contentResource,
	contentResourceVersion as contentResourceVersionTable,
} from '@/db/schema'
import { Post } from '@/lib/posts'
import { and, desc, eq } from 'drizzle-orm'

import { generateContentHash } from './posts'

/**
 * True only for a primary-key collision on this exact id. MySQL cuts
 * the value it reports to 64 characters.
 */
export function isDuplicatePostKey(
	error: unknown,
	id: string,
	table: 'ContentResource' | 'ContentResourceVersion',
) {
	if (!(error instanceof Error)) return false
	const [, entry, key] =
		/Duplicate entry '([^']*)' for key '([^']*)'/.exec(error.message) ?? []
	return (
		entry === id.slice(0, 64) &&
		(key === 'PRIMARY' || !!key?.endsWith(`${table}.PRIMARY`))
	)
}

export const isDuplicateVersion = (error: unknown, id: string) =>
	isDuplicatePostKey(error, id, 'ContentResourceVersion')

/** A content hash was already used by a different post. */
export class PostVersionCollisionError extends Error {
	readonly code = 'post_version_collision' as const

	constructor() {
		super('Post version belongs to another post')
	}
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
	const matchesPointer = post.currentVersionId === versionId

	const insert = async (trx: Transaction) => {
		// The pointer can still match the text after the version row is gone. Keep
		// this lookup in the transaction so a collision can never retarget another
		// post.
		const existingVersion = await trx.query.contentResourceVersion.findFirst({
			where: eq(contentResourceVersionTable.id, versionId),
			columns: { resourceId: true },
		})
		if (existingVersion) {
			if (existingVersion.resourceId !== post.id)
				throw new PostVersionCollisionError()
			// Only the saving transaction holds the post lock across the read.
			if (tx && matchesPointer) return
			await trx
				.update(contentResource)
				.set({ currentVersionId: versionId })
				.where(eq(contentResource.id, post.id))
			post.currentVersionId = versionId
			return
		}

		// When restoring a missing parent, start a fresh chain.
		const referenced =
			post.currentVersionId &&
			!matchesPointer &&
			(await trx.query.contentResourceVersion.findFirst({
				where: and(
					eq(contentResourceVersionTable.resourceId, post.id),
					eq(contentResourceVersionTable.parentVersionId, versionId),
				),
				columns: { id: true },
			}))
		await trx.insert(contentResourceVersionTable).values({
			id: versionId,
			resourceId: post.id,
			parentVersionId:
				matchesPointer || referenced ? null : post.currentVersionId,
			versionNumber: (await getLatestVersionNumber(post.id, trx)) + 1,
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
		const [created] = await connection
			.select({ resourceId: contentResourceVersionTable.resourceId })
			.from(contentResourceVersionTable)
			.where(eq(contentResourceVersionTable.id, versionId))
			.for('update')
		if (created && created.resourceId !== post.id)
			throw new PostVersionCollisionError()
		if (!created) throw error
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
