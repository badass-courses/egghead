import 'server-only'

import { db } from '@/db'
import { contentContributions } from '@/db/schema'
import { guid } from '@coursebuilder/utils/guid'
import { and, eq, inArray, isNull } from 'drizzle-orm'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export class UnsupportedCredits extends Error {}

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
>(credits: T[], ownerId?: string) {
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
 * The records to hand over when a post gets another teacher. Refuses several
 * teachers that were imported: nobody can tell which of them to replace.
 */
export async function creditsToMove(
	{ query }: Pick<Transaction, 'query'>,
	postId: string,
	requireTeacherRoles = false,
) {
	const active = await query.contentContributions.findMany({
		where: and(eq(contentContributions.contentId, postId), activeCredits()),
		with: { contributionType: { columns: { slug: true } } },
	})
	const credits = teacherCredits(active)
	if (requireTeacherRoles && active.length !== credits.length)
		throw new UnsupportedCredits('This post has other credits. Change its author by hand.')
	if (
		new Set(credits.map(({ userId }) => userId)).size > 1 &&
		credits.some(({ contributionType }) => contributionType?.slug === 'instructor')
	)
		throw new UnsupportedCredits(`Post ${postId} has several teachers. Change it by hand.`)
	return credits
}

/**
 * Hands the teacher's record of a post over to someone. Coauthors and credits
 * such as editor or producer stay.
 */
export async function moveTeacherCredit(
	tx: Transaction,
	post: { id: string; createdById: string },
	userId: string,
	authorTypeId: string,
	requireTeacherRoles = false,
) {
	const credits = await creditsToMove(tx, post.id, requireTeacherRoles)
	const owned = credits.filter((credit) => credit.userId === post.createdById)
	// An imported row belongs to whoever ran the import. Its one teacher is the
	// one to replace. Coauthors stay.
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
}
