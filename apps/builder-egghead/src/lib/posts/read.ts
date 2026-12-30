import 'server-only'

import { redirect } from 'next/navigation'
import { db } from '@/db'
import {
	contentResource,
	contentResourceResource,
	contentResourceTag as contentResourceTagTable,
} from '@/db/schema'
import { type Post, PostSchema } from '@/lib/posts'
import { createNewPostVersion, PostVersionCollisionError } from '@/lib/posts-version-query'
import { and, asc, desc, eq, isNull, or, sql } from 'drizzle-orm'
import { z } from 'zod'

import { withoutPostAudit } from './post-audit'
import { siteAccess } from './site-access'

function livePost() {
	return and(
		eq(contentResource.type, 'post'),
		isNull(contentResource.deletedAt),
	)
}

// Retiring a lesson or section preserves its outline links for recovery.
function withLiveChildren<
	T extends {
		resources: {
			deletedAt: Date | null
			resource: { deletedAt: Date | null; fields?: Record<string, unknown> | null } | null
		}[]
	},
>(post: T) {
	return {
		...post,
		resources: post.resources
			.filter(({ deletedAt, resource }) => !deletedAt && resource && !resource.deletedAt)
			.map((edge) => ({
				...edge,
				resource: edge.resource && withoutPostAudit(edge.resource),
			})),
	}
}

/** Imported courses have no `postType`. It would become the default, "lesson". */
function withKind<
	T extends { type: string; fields: Record<string, unknown> | null },
>(post: T) {
	return post.type === 'course'
		? { ...post, fields: { postType: 'course', ...post.fields } }
		: post
}

/**
 * The parsed posts, with `access` as it applies on egghead.io. The field alone can
 * say something else, and an editor must see what their lesson really does.
 */
async function withSiteAccess(
	posts: Post[],
	stored: Parameters<typeof siteAccess>[0],
): Promise<Post[]> {
	const access = await siteAccess(stored)
	return posts.map((post) => ({
		...post,
		fields: {
			...post.fields,
			access: access.get(post.id) ?? post.fields.access,
		},
	}))
}

/**
 * Get a post by slug or ID
 */
export async function getPost(
	slug: string,
	{ initializeVersion = true } = {},
): Promise<Post | null> {
	const postData = await db.query.contentResource.findFirst({
		where: and(
			isNull(contentResource.deletedAt),
			or(
				eq(sql`JSON_EXTRACT (${contentResource.fields}, "$.slug")`, slug),
				eq(contentResource.id, slug),
			),
		),
		with: {
			tags: {
				with: {
					tag: true,
				},
				orderBy: asc(contentResourceTagTable.position),
			},
			resources: {
				with: {
					resource: true,
				},
				orderBy: asc(contentResourceResource.position),
			},
		},
	})

	if (!postData) return null
	const parsedPost = PostSchema.safeParse(
		withKind(withLiveChildren(postData)),
	)
	if (!parsedPost.success) {
		console.error(
			'Error parsing post',
			postData.id,
			parsedPost.error.issues.map(({ path }) => path),
		)
		return null
	}

	const [post = parsedPost.data] = await withSiteAccess(
		[parsedPost.data],
		[postData],
	)

	if (initializeVersion && !post.currentVersionId) {
		try {
			await createNewPostVersion(post)
		} catch (error) {
			if (!(error instanceof PostVersionCollisionError)) throw error
			console.error(error.message, post.id)
		}
	}

	return post
}

export async function getAllPostsForUser(
	userId?: string,
	search?: string,
	postType?: string,
): Promise<Post[]> {
	if (!userId) {
		redirect('/')
	}

	const whereConditions = [livePost(), eq(contentResource.createdById, userId)]

	// Add search condition
	if (search) {
		whereConditions.push(
			sql`LOWER(JSON_EXTRACT(${contentResource.fields}, '$.title')) LIKE ${`%${search.toLowerCase()}%`}`,
		)
	}

	// Add post type filter
	if (postType && postType !== 'all') {
		whereConditions.push(
			sql`JSON_EXTRACT(${contentResource.fields}, '$.postType') = ${postType}`,
		)
	}

	const posts = await db.query.contentResource.findMany({
		where: and(...whereConditions),
		with: {
			tags: {
				with: {
					tag: true,
				},
				orderBy: asc(contentResourceTagTable.position),
			},
			resources: {
				with: {
					resource: true,
				},
				orderBy: asc(contentResourceResource.position),
			},
		},
		orderBy: desc(contentResource.createdAt),
	})

	const postsParsed = z.array(PostSchema).safeParse(posts.map(withLiveChildren))
	if (!postsParsed.success) {
		console.error('Error parsing posts', postsParsed.error)
		return []
	}

	return withSiteAccess(postsParsed.data, posts)
}

/**
 * Get all courses that include this post
 */
export async function getCoursesForPost(postId: string) {
	return await db
		.select({
			courseId: contentResource.id,
			courseTitle: sql`JSON_EXTRACT(${contentResource.fields}, '$.title')`,
			courseSlug: sql`JSON_EXTRACT(${contentResource.fields}, '$.slug')`,
			eggheadPlaylistId: sql`JSON_EXTRACT(${contentResource.fields}, '$.eggheadPlaylistId')`,
		})
		.from(contentResource)
		.innerJoin(
			contentResourceResource,
			eq(contentResource.id, contentResourceResource.resourceOfId),
		)
		.where(
			and(
				eq(contentResourceResource.resourceId, postId),
				isNull(contentResource.deletedAt),
				isNull(contentResourceResource.deletedAt),
				sql`JSON_EXTRACT(${contentResource.fields}, '$.postType') = 'course'`,
			),
		)
}
