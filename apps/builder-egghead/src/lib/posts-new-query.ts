import 'server-only'

import type { ContentAudit } from '@egghead/core/content'

import { courseBuilderAdapter, db } from '@/db'
import {
	contentContributions,
	contentResource,
	contentResourceResource,
	contentResourceVersion,
	contributionTypes,
	users,
} from '@/db/schema'
import {
	generateContentHash,
	NewPostSchema,
	PostSchema,
	type NewPost,
	type Post,
} from '@/lib/posts'
import { EggheadApiError } from '@/errors/egghead-api-error'
import { activeRoles } from '@/server/active-roles'
import { guid } from '@coursebuilder/utils/guid'
import slugify from '@sindresorhus/slugify'
import { and, eq, isNull } from 'drizzle-orm'

import {
	createEggheadCourse,
	createEggheadLesson,
	createEggheadLessonVersion,
	getEggheadUserProfile,
} from './egghead'
import {
	DatabaseError,
	ExternalServiceError,
	PostCreationError,
} from './errors/post-errors'
import { getPost } from './posts/read'
import { recordPostWrite } from './posts/post-audit'
import { accessMarks } from './posts/site-access'
import { createNewPostVersion } from './posts-version-query'

export const usesCourseBuilderPosts = () =>
	process.env.BUILDER_CB_POSTS === 'true'

export class PostWriteRefusal extends Error {
	/**
	 * @param code - Tells an API client that a 401 is about the person's
	 * egghead.io account, not the client's own token
	 */
	constructor(
		message: string,
		readonly status: 401 | 403 | 503,
		readonly code?: 'egghead_sign_in_expired' | 'egghead_instructor_missing',
	) {
		super(message)
	}
}

export function requirePostCreationOpen() {
	if (process.env.BUILDER_POST_CREATION_PAUSED === 'true') {
		throw new PostWriteRefusal('Post creation and reassignment paused', 503)
	}
}

/**
 * The old site's profile for whoever is saving. Call it before writing
 * anything, so a sign-in that has run out stops the save instead of failing
 * after it. The message is safe to show.
 */
export async function requireEggheadProfile(userId: string) {
	try {
		return await getEggheadUserProfile(userId)
	} catch (error) {
		console.error('egghead profile lookup failed, nothing saved', error)
		const signedOut =
			error instanceof EggheadApiError
				? error.status === 401
				: error instanceof Error &&
					['no-account', 'no-token', 'token-expired'].includes(error.message)
		throw signedOut
			? new PostWriteRefusal(
					'Your egghead sign-in has expired, so nothing was saved. Sign in again, then retry.',
					401,
					'egghead_sign_in_expired',
				)
			: new PostWriteRefusal(
					'egghead.io did not answer, so nothing was saved. Try again in a minute.',
					503,
				)
	}
}

export function newPostSchema() {
	return usesCourseBuilderPosts() ? NewPostSchema.strict() : NewPostSchema
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

// The instructor picker lists contributors. A stale role, an admin permission
// alone or a former assignment does not make someone an eligible author.
export async function requireAuthor(tx: Transaction, userId: string, requireName = false) {
	const author = await tx.query.users.findFirst({
		where: eq(users.id, userId),
		columns: { id: true, name: true },
		with: { roles: { with: { role: true } } },
	})
	if (
		!author ||
		author.id !== userId ||
		(requireName && !author.name?.trim()) ||
		!activeRoles(author.roles).some((role) => role.name === 'contributor')
	) {
		throw new PostWriteRefusal('Ineligible post author', 403)
	}
	return authorTypeId(tx)
}

export async function authorTypeId({ query }: Pick<Transaction, 'query'>) {
	const type = await query.contributionTypes.findFirst({
		where: and(
			eq(contributionTypes.slug, 'author'),
			eq(contributionTypes.active, true),
			isNull(contributionTypes.deletedAt),
		),
	})
	if (!type) throw new Error('Missing active author contribution type')
	return type.id
}

type NewPostInput = NewPost & {
	createdById: string
	fields?: Partial<
		Pick<
			Post['fields'],
			'body' | 'description' | 'summary' | 'image' | 'ogImage' | 'github' | 'gitpod'
		>
	>
	contentMcpAudit?: ContentAudit
	postId?: string
}
type Video = Awaited<
	ReturnType<typeof courseBuilderAdapter.getVideoResource>
> | null

export async function writeNewPostToDatabase(
	input: NewPostInput,
): Promise<Post> {
	requirePostCreationOpen()
	if (usesCourseBuilderPosts()) return createCourseBuilderDraft(input)

	const profile = await requireEggheadProfile(input.createdById)
	if (!profile?.instructor?.id) {
		throw new PostWriteRefusal(
			'Unauthorized: egghead instructor profile not found',
			401,
			'egghead_instructor_missing',
		)
	}
	return createLegacyPost({
		...input,
		eggheadInstructorId: profile.instructor.id,
		eggheadUserId: profile.id,
	})
}

async function createCourseBuilderDraft({
	createdById,
	title,
	postType,
	videoResourceId,
	fields: initialFields,
	contentMcpAudit,
	postId,
}: NewPostInput) {
	return db.transaction(async (tx) => {
		const contributionTypeId = await requireAuthor(tx, createdById)
		const suffix = guid()
		const id = postId ?? `post_${suffix}`
		const fields = {
			...initialFields,
			title,
			postType,
			slug: `${slugify(title)}~${suffix}`,
			state: 'draft',
			visibility: 'public',
			// As in the mode with Rails. Open by mistake is worse than locked.
			...accessMarks('pro'),
		}
		await tx.insert(contentResource).values({
			id,
			type: 'post',
			createdById,
			fields: { ...fields, ...recordPostWrite(null, contentMcpAudit) },
		})
		await tx.insert(contentContributions).values({
			id: `cc-${suffix}`,
			userId: createdById,
			contentId: id,
			contributionTypeId,
		})
		if (videoResourceId) {
			await tx
				.insert(contentResourceResource)
				.values({ resourceOfId: id, resourceId: videoResourceId })
		}

		// getPost initializes missing versions outside this transaction.
		const post = PostSchema.parse(
			await tx.query.contentResource.findFirst({
				where: eq(contentResource.id, id),
				with: { resources: { with: { resource: true } }, tags: true },
			}),
		)
		const currentVersionId = `version~${generateContentHash(post)}`
		await tx.insert(contentResourceVersion).values({
			id: currentVersionId,
			resourceId: id,
			versionNumber: 1,
			fields,
			createdById,
		})
		await tx
			.update(contentResource)
			.set({ currentVersionId })
			.where(eq(contentResource.id, id))
		return { ...post, currentVersionId }
	})
}

const TYPES_WITH_LESSONS = ['lesson', 'podcast']
const TYPES_WITH_PLAYLISTS = ['course', 'playlist']

async function createLegacyPost(
	input: NewPostInput & { eggheadInstructorId: number; eggheadUserId: number },
): Promise<Post> {
	const { title, videoResourceId, postType, createdById } = input
	const postGuid = guid()
	let videoResource: Video = null
	if (videoResourceId) {
		try {
			videoResource =
				await courseBuilderAdapter.getVideoResource(videoResourceId)
		} catch (error) {
			throw new ExternalServiceError('egghead', 'fetch video resource', error, {
				videoResourceId,
			})
		}
	}
	const { eggheadLessonId, eggheadPlaylistId } = await createExternalResources({
		...input,
		postGuid,
		videoResource,
	})
	try {
		const post = await createCorePost({
			newPostId: `post_${postGuid}`,
			title,
			postGuid,
			postType,
			createdById,
			eggheadLessonId,
			eggheadPlaylistId,
		})
		await handleContributions({ createdById, postId: post.id, postGuid })
		await updateExternalSystems({
			post,
			postType,
			eggheadLessonId,
			videoResource,
		})
		await createNewPostVersion(post)
		if (eggheadLessonId) {
			await createEggheadLessonVersion({
				eggheadLessonId,
				eggheadUserId: input.eggheadUserId,
				versionNote: 'Initial version',
			})
		}
		return post
	} catch (error) {
		if (error instanceof PostCreationError) throw error
		throw new PostCreationError('Failed to create post', error)
	}
}

async function createExternalResources({
	title,
	postGuid,
	postType,
	eggheadInstructorId,
	eggheadUserId,
	videoResource,
}: {
	title: string
	postGuid: string
	postType: string
	eggheadInstructorId: number
	eggheadUserId: number
	videoResource: Video
}) {
	const isLessonType = TYPES_WITH_LESSONS.includes(postType)
	const isPlaylistType = TYPES_WITH_PLAYLISTS.includes(postType)

	let eggheadLessonId: number | null = null
	let eggheadPlaylistId: number | null = null

	if (isLessonType) {
		try {
			eggheadLessonId = await createEggheadLesson({
				title,
				slug: `${slugify(title)}~${postGuid}`,
				instructorId: eggheadInstructorId,
				guid: postGuid,
				...(videoResource?.muxPlaybackId && {
					hlsUrl: `https://stream.mux.com/${videoResource.muxPlaybackId}.m3u8`,
				}),
			})

			if (!eggheadLessonId) {
				throw new Error('No lesson ID returned')
			}
		} catch (error) {
			throw new ExternalServiceError('egghead', 'create lesson', error, {
				title,
				postGuid,
			})
		}
	}

	if (isPlaylistType) {
		try {
			const playlist = await createEggheadCourse({
				title,
				guid: postGuid,
				ownerId: eggheadUserId,
			})

			if (!playlist) {
				throw new Error('No playlist returned')
			}

			eggheadPlaylistId = playlist.id
		} catch (error) {
			throw new ExternalServiceError('egghead', 'create playlist', error, {
				title,
				postGuid,
			})
		}
	}

	return { eggheadLessonId, eggheadPlaylistId }
}

async function createCorePost({
	newPostId,
	title,
	postGuid,
	postType,
	createdById,
	eggheadLessonId,
	eggheadPlaylistId,
}: {
	newPostId: string
	title: string
	postGuid: string
	postType: string
	createdById: string
	eggheadLessonId: number | null
	eggheadPlaylistId: number | null
}): Promise<Post> {
	try {
		await db.insert(contentResource).values({
			id: newPostId,
			type: 'post',
			createdById,
			fields: {
				title,
				state: 'draft',
				visibility: 'public',
				slug: `${slugify(title)}~${postGuid}`,
				postType,
				access: 'pro',
				...(eggheadLessonId ? { eggheadLessonId } : {}),
				...(eggheadPlaylistId ? { eggheadPlaylistId } : {}),
			},
		})

		const post = await getPost(newPostId)

		if (!post) {
			throw new Error('Post not found after creation')
		}

		return post
	} catch (error) {
		throw new DatabaseError('create core post', error, { newPostId, title })
	}
}

async function handleContributions({
	createdById,
	postId,
	postGuid,
}: {
	createdById: string
	postId: string
	postGuid: string
}) {
	try {
		const contributionType = await db.query.contributionTypes.findFirst({
			where: eq(contributionTypes.slug, 'author'),
		})

		if (contributionType) {
			await db.insert(contentContributions).values({
				id: `cc-${postGuid}`,
				userId: createdById,
				contentId: postId,
				contributionTypeId: contributionType.id,
			})
		}
	} catch (error) {
		throw new DatabaseError('handle contributions', error, {
			createdById,
			postId,
		})
	}
}

async function updateExternalSystems({
	post,
	postType,
	eggheadLessonId,
	videoResource,
}: {
	post: Post
	postType: string
	eggheadLessonId: number | null
	videoResource: Video
}) {
	const isLessonType = TYPES_WITH_LESSONS.includes(postType)

	try {
		if (isLessonType && eggheadLessonId && videoResource) {
			await db
				.insert(contentResourceResource)
				.values({ resourceOfId: post.id, resourceId: videoResource.id })
		}
	} catch (error) {
		throw new DatabaseError('update post resources', error, {
			postId: post.id,
			postType,
		})
	}
}
