import 'server-only'

import type { ContentAudit } from '@egghead/core/content'

import { db } from '@/db'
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
	PostSchema,
	type NewPost,
	type Post,
} from '@/lib/posts'
import { activeRoles } from '@/server/active-roles'
import { guid } from '@coursebuilder/utils/guid'
import slugify from '@sindresorhus/slugify'
import { and, eq, isNull } from 'drizzle-orm'

import { recordPostWrite } from './posts/post-audit'
import { accessMarks } from './posts/site-access'

export class PostWriteRefusal extends Error {
	constructor(
		message: string,
		readonly status: 403 | 503,
	) {
		super(message)
	}
}

export function requirePostCreationOpen() {
	if (process.env.BUILDER_POST_CREATION_PAUSED === 'true') {
		throw new PostWriteRefusal('Post creation and reassignment paused', 503)
	}
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

// Only contributors can be credited. A stale role, an admin permission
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

export async function writeNewPostToDatabase({
	createdById,
	title,
	postType,
	videoResourceId,
	fields: initialFields,
	contentMcpAudit,
	postId,
}: NewPostInput): Promise<Post> {
	requirePostCreationOpen()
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
