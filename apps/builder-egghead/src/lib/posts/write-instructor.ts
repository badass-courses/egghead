import 'server-only'

import { revalidateTag } from 'next/cache'
import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { and, eq, isNull } from 'drizzle-orm'
import type { ContentAudit } from '@egghead/core/content'
import { ContentFailure } from '@egghead/core/contracts/content'
import { PostSchema } from '@/lib/posts'
import { syncEggheadResourceInstructor } from '../egghead'
import { refreshPostInTypeSense, upsertPostToTypeSense } from '../typesense/post'
import {
	authorTypeId,
	requireAuthor,
	requirePostCreationOpen,
	usesCourseBuilderPosts,
} from '../posts-new-query'
import { creditsToMove, moveTeacherCredit, UnsupportedCredits } from './credits'
import { getPost } from './read'
import { recordPostWrite } from './post-audit'
import { refreshWeb } from './refresh-web'
import { PostUpdateIncomplete, requireStagedIndex } from './write-internal'

/** Both callers require an administrator before entering this writer. */
export async function writePostInstructor(postId: string, userId: string, audit?: ContentAudit) {
	requirePostCreationOpen()
	const native = usesCourseBuilderPosts()
	if (audit) {
		if (!native) throw new Error('CourseBuilder posts required')
		requireStagedIndex()
	}
	let typeId: string | undefined
	if (!native) {
		// egghead.io goes before us. When it refuses, nothing here has changed yet.
		// So whatever would stop us has to do that before we ask.
		typeId = await authorTypeId(db)
		await creditsToMove(db, postId)
		try {
			await syncEggheadResourceInstructor(postId, userId)
		} catch (error) {
			console.error(
				`Instructor ${userId} for post ${postId}: nothing changed here, egghead.io may have`,
				error,
			)
			throw error
		}
	}

	const change = db.transaction(async (tx) => {
		const [post] = await tx
			.select()
			.from(contentResource)
			.where(
				and(
					eq(contentResource.id, postId),
					...(native && !audit ? [eq(contentResource.type, 'post')] : []),
					isNull(contentResource.deletedAt),
				),
			)
			.for('update')
		if (!post || post.id !== postId || (audit && post.fields?.state === 'deleted')) {
			if (audit) throw new ContentFailure({ code: 'NotFound', id: postId, message: 'Post unavailable.' })
			throw new Error('Post unavailable')
		}
		if (audit) {
			if (post.type !== 'post' || !PostSchema.safeParse(post).success)
				throw new ContentFailure({ code: 'UnsupportedPost', id: postId, message: "This kind of post can't be edited here." })
			const name = post.fields?.instructor?.name
			if (typeof name === 'string' && name.trim())
				throw new UnsupportedCredits('This post names its own instructor. Change it by hand.')
		}
		typeId ??= await requireAuthor(tx, userId, !!audit)
		await moveTeacherCredit(tx, post, userId, typeId, !!audit)
		await tx
			.update(contentResource)
			.set({
				createdById: userId,
				...(audit && { fields: { ...post.fields, ...recordPostWrite(post.fields, audit) } }),
			})
			.where(eq(contentResource.id, postId))
	})
	try {
		await change
	} catch (error) {
		if (!native)
			console.error(
				`Post ${postId}: egghead.io was asked to name ${userId} as the instructor (it ignores courses). The change failed here, so our row, record and search should still name the one before.`,
				error,
			)
		throw error
	}
	try {
		if (native) revalidateTag('posts', 'max')
		refreshWeb([postId])
		if (native) return await refreshPostInTypeSense(postId)
	} catch (error) {
		if (audit) throw new PostUpdateIncomplete(error, postId)
		throw error
	}

	try {
		const post = await getPost(postId)
		if (!post) throw new Error('Post unavailable')
		await upsertPostToTypeSense(post, 'save')
	} catch (error) {
		console.error(`Post ${postId} has a new instructor, but not in search`, error)
	}
}
