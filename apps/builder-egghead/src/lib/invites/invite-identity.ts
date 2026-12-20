import 'server-only'

import { isSuppressedRecipient } from '@/coursebuilder/erasure-suppression'
import { db } from '@/db'
import {
	invites,
	organizationMemberships,
	profiles,
	roles,
	userRoles,
	users,
} from '@/db/schema'
import type { InstructorInviteCompleted } from '@/inngest/events/instructor-invite-completed'
import { isSafeSignInEmail } from '@egghead/core/email-identity'
import { normalizeSuppressionEmail } from '@egghead/core/erasure-suppression'
import { and, eq, gt, isNull, or } from 'drizzle-orm'
import { NonRetriableError, RetryAfterError } from 'inngest'

import { inviteDerivedId } from './invite-rails-identity'
import { isInviteProfileImage, profileCreationProblem, userDisplayLimit } from './invite-rules'

// Optional server settings. Registration changes take effect when Inngest serves
// the new deployment. Workers also check the pause on each invocation.
export const cbJobsOnly = () => process.env.EGGHEAD_BUILDER_CB_JOBS === 'true'
export const invitesPaused = () =>
	cbJobsOnly() && process.env.EGGHEAD_BUILDER_INSTRUCTOR_INVITES !== 'true'

// A pause can land between enqueue and execution, or between durable steps.
// Leave the run retryable so accepted work never looks successfully processed.
export function requireInviteWorkerEnabled() {
	if (invitesPaused()) throw new RetryAfterError('Instructor invites paused', '15m')
}

export const EGGHEAD_ORGANIZATION_ID = '4a2f87c3-bd6e-4a50-ae1d-35b91c7f624d'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

// MySQL can match an accent-insensitive twin. Check the actual row and bind
// its byte-exact ID before mailing the link. Never provision an account here.
export async function inviteUser(email: string, tx?: Transaction) {
	if (!isSafeSignInEmail(email) || (await isSuppressedRecipient(email))) return null
	const lookup = (tx ?? db)
		.select({ id: users.id, email: users.email, emailVerified: users.emailVerified })
		.from(users)
		.where(eq(users.email, normalizeSuppressionEmail(email)))
		.limit(2)
	const rows = await (tx ? lookup.for('update') : lookup)
	const user = rows[0]
	if (
		rows.length !== 1 ||
		!user?.id ||
		!user.emailVerified ||
		!isSafeSignInEmail(user.email) ||
		normalizeSuppressionEmail(user.email) !== normalizeSuppressionEmail(email)
	)
		return null
	return user.id
}

export async function slackAuthor(userId: string) {
	const user = await db.query.users.findFirst({
		where: eq(users.id, userId),
		columns: { id: true, fields: true, name: true, image: true },
	})
	const channel: unknown = user?.fields?.slackChannelId
	if (!user || user.id !== userId || typeof channel !== 'string' || !channel.trim()) return null
	return { channel: channel.trim(), name: user.name ?? '', image: user.image ?? '' }
}

function hold(): never {
	throw new NonRetriableError('Instructor invite requires review')
}

// One transaction is one durable step. A lost response can replay the committed
// invite. An interrupted grant rolls back, including its contributor assignment.
// This is editorial access only. No account creation or payout decision.
export async function completeInvite(data: InstructorInviteCompleted['data']) {
	return db.transaction(async (tx) => {
		const [invite] = await tx
			.select()
			.from(invites)
			.where(eq(invites.id, data.inviteId))
			.for('update')
		if (
			!invite ||
			invite.id !== data.inviteId ||
			!invite.invitedById ||
			!invite.userId ||
			!invite.confirmedAt ||
			invite.canceledAt ||
			!isSafeSignInEmail(data.email) ||
			!isSafeSignInEmail(invite.acceptedEmail) ||
			normalizeSuppressionEmail(data.email) !== normalizeSuppressionEmail(invite.inviteEmail) ||
			normalizeSuppressionEmail(invite.acceptedEmail) !==
				normalizeSuppressionEmail(invite.inviteEmail)
		)
			hold()
		// A commit can outlive its step result. Resume downstream steps without
		// reapplying the profile or grants, even if the link has since expired.
		if (invite.inviteState === 'COMPLETED' && invite.completedAt) return invite.userId
		if (invite.completedAt || !invite.expiresAt || profileCreationProblem(invite, data.email))
			hold()

		const userId = await inviteUser(invite.inviteEmail, tx)
		if (!userId || userId !== invite.userId) hold()
		const contributor = await tx
			.select()
			.from(roles)
			.where(and(eq(roles.name, 'contributor'), isNull(roles.organizationId)))
			.limit(2)
			.for('update')
		const role = contributor[0]
		if (
			contributor.length !== 1 ||
			!role ||
			role.name !== 'contributor' ||
			!role.active ||
			role.deletedAt
		)
			hold()

		const membershipId = inviteDerivedId(invite.id, 'organization-membership')
		const profileId = inviteDerivedId(invite.id, 'instructor-profile')
		const membership = or(
			eq(organizationMemberships.id, membershipId),
			and(
				eq(organizationMemberships.userId, userId),
				eq(organizationMemberships.organizationId, EGGHEAD_ORGANIZATION_ID),
			),
		)
		const profile = or(
			eq(profiles.id, profileId),
			and(eq(profiles.userId, userId), eq(profiles.type, 'instructor')),
		)
		const assignment = and(eq(userRoles.userId, userId), eq(userRoles.roleId, role.id))
		// Neither a pre-existing owner nor a revoked role may be overwritten.
		if (
			(await tx.select().from(organizationMemberships).where(membership).limit(1).for('update'))
				.length ||
			(await tx.select().from(profiles).where(profile).limit(1).for('update')).length ||
			(await tx.select().from(userRoles).where(assignment).limit(1).for('update')).length
		)
			hold()

		await tx.insert(organizationMemberships).values({
			id: membershipId,
			organizationId: EGGHEAD_ORGANIZATION_ID,
			userId,
			role: 'instructor',
			invitedById: invite.invitedById,
		})
		await tx.insert(profiles).values({
			id: profileId,
			userId,
			type: 'instructor',
			fields: {
				blueSky: data.bluesky || null,
				twitter: data.twitter || null,
				website: data.website || null,
				bio: data.bio || null,
			},
		})
		await tx.insert(userRoles).values({ userId, roleId: role.id, active: true })

		const [member] = await tx.select().from(organizationMemberships).where(membership)
		const [created] = await tx.select().from(profiles).where(profile)
		const [grant] = await tx.select().from(userRoles).where(assignment)
		if (
			member?.id !== membershipId ||
			member.userId !== userId ||
			member.organizationId !== EGGHEAD_ORGANIZATION_ID ||
			member.role !== 'instructor' ||
			created?.id !== profileId ||
			created.userId !== userId ||
			created.type !== 'instructor' ||
			grant?.userId !== userId ||
			grant.roleId !== role.id ||
			!grant.active ||
			grant.deletedAt ||
			(await isSuppressedRecipient(invite.inviteEmail))
		)
			hold()

		const name = [data.firstName?.trim(), data.lastName?.trim()].filter(Boolean).join(' ')
		const image = data.profileImageUrl?.trim()
		if (name.length > userDisplayLimit) hold()
		const display: { name?: string; image?: string } = {}
		if (name) display.name = name
		if (image && image.length <= userDisplayLimit && isInviteProfileImage(image)) {
			display.image = image
		}
		if (display.name || display.image) {
			await tx.update(users).set(display).where(eq(users.id, userId))
		}

		const now = new Date()
		const result = await tx
			.update(invites)
			.set({ inviteState: 'COMPLETED', completedAt: now })
			.where(
				and(
					eq(invites.id, invite.id),
					eq(invites.inviteState, 'VERIFIED'),
					eq(invites.userId, userId),
					gt(invites.expiresAt, now),
				),
			)
		if (result.rowsAffected !== 1) hold()
		return userId
	})
}
