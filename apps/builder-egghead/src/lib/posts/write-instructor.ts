import 'server-only'

import { revalidateTag } from 'next/cache'
import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { and, eq, isNull } from 'drizzle-orm'
import type { ContentAudit } from '@egghead/core/content'
import { ContentFailure } from '@egghead/core/contracts/content'
import { PostSchema } from '@/lib/posts'
import { refreshPostInTypeSense } from '../typesense/post'
import { requireAuthor, requirePostCreationOpen } from '../posts-new-query'
import { moveTeacherCredit, UnsupportedCredits } from './credits'
import { recordPostWrite } from './post-audit'
import { refreshWeb } from './refresh-web'
import { PostUpdateIncomplete, requireIndexOpen } from './write-internal'

/** The content tool checks for an administrator before calling this writer. */
export async function writePostInstructor(postId: string, userId: string, audit: ContentAudit) {
	requirePostCreationOpen()
	requireIndexOpen()
	await db.transaction(async (tx) => {
		const [post] = await tx
			.select()
			.from(contentResource)
			.where(and(eq(contentResource.id, postId), isNull(contentResource.deletedAt)))
			.for('update')
		if (!post || post.id !== postId || post.fields?.state === 'deleted')
			throw new ContentFailure({ code: 'NotFound', id: postId, message: 'Post unavailable.' })
		if (post.type !== 'post' || !PostSchema.safeParse(post).success)
			throw new ContentFailure({ code: 'UnsupportedPost', id: postId, message: "This kind of post can't be edited here." })
		const name = post.fields?.instructor?.name
		if (typeof name === 'string' && name.trim())
			throw new UnsupportedCredits('This post names its own instructor. Change it by hand.')
		const typeId = await requireAuthor(tx, userId, true)
		await moveTeacherCredit(tx, post, userId, typeId, true)
		await tx
			.update(contentResource)
			.set({
				createdById: userId,
				fields: { ...post.fields, ...recordPostWrite(post.fields, audit) },
			})
			.where(eq(contentResource.id, postId))
	})
	try {
		revalidateTag('posts', 'max')
		refreshWeb([postId])
		return await refreshPostInTypeSense(postId)
	} catch (error) {
		throw new PostUpdateIncomplete(error, postId)
	}
}
