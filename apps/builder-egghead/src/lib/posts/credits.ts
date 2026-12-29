import 'server-only'

import { db } from '@/db'
import { contentContributions, contentResource } from '@/db/schema'
import { guid } from '@coursebuilder/utils/guid'
import { and, eq, inArray, isNull } from 'drizzle-orm'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** The records that count: not switched off and not deleted. */
export const activeCredits = () =>
	and(
		eq(contentContributions.active, true),
		isNull(contentContributions.deletedAt),
	)

/**
 * Who teaches it, by the records and not by who made the row: an import made many.
 * With several, the row's owner comes first. The others keep a fixed order.
 */
export function teacherCredits<
	T extends {
		id: string
		userId: string
		contributionType: { slug: string | null } | null
	},
>(credits: T[], ownerId: string) {
	return credits
		.filter(({ contributionType }) =>
			['author', 'instructor'].includes(contributionType?.slug ?? ''),
		)
		.sort(
			(a, b) =>
				Number(b.userId === ownerId) - Number(a.userId === ownerId) ||
				a.id.localeCompare(b.id),
		)
}

/**
 * Makes someone the owner and hands them the teacher's record. Coauthors and
 * credits such as editor or producer stay.
 */
export async function changeTeacher(
	tx: Transaction,
	post: { id: string; createdById: string },
	userId: string,
	authorTypeId: string,
) {
	const credits = teacherCredits(
		await tx.query.contentContributions.findMany({
			where: and(eq(contentContributions.contentId, post.id), activeCredits()),
			with: { contributionType: { columns: { slug: true } } },
		}),
		post.createdById,
	)
	const owned = credits.filter((credit) => credit.userId === post.createdById)
	// An imported row belongs to whoever ran the import. Its one teacher is the
	// one to replace. Among several we can't tell, so they all stay.
	const previous = owned.length || credits.length > 1 ? owned : credits
	const theirs = () =>
		inArray(
			contentContributions.id,
			previous.map(({ id }) => id),
		)

	if (credits.some((credit) => credit.userId === userId)) {
		if (owned.length && post.createdById !== userId)
			await tx.delete(contentContributions).where(theirs())
	} else if (previous.length) {
		await tx.update(contentContributions).set({ userId }).where(theirs())
	} else {
		await tx.insert(contentContributions).values({
			id: `cc-${guid()}`,
			contentId: post.id,
			userId,
			contributionTypeId: authorTypeId,
		})
	}
	await tx
		.update(contentResource)
		.set({ createdById: userId })
		.where(eq(contentResource.id, post.id))
}
