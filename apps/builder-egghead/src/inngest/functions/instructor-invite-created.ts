import { isSuppressedRecipient } from '@/coursebuilder/erasure-suppression'
import { sendAnEmail } from '@/coursebuilder/send-email'
import { db } from '@/db'
import { invites } from '@/db/schema'
import InstructorInviteEmail from '@/emails/instructor-invite-email'
import { INSTRUCTOR_INVITE_CREATED_EVENT } from '@/inngest/events/instructor-invite-created'
import { inngest } from '@/inngest/inngest.server'
import { cbJobsOnly, requireInviteWorkerEnabled, inviteUser } from '@/lib/invites/invite-identity'
import { eq, sql } from 'drizzle-orm'
import { NonRetriableError } from 'inngest'
import { customAlphabet } from 'nanoid'

// Invite links are bearer secrets until accepted, so make them unguessable.
const nanoid = customAlphabet('1234567890abcdefghijklmnopqrstuvwxyz', 24)

export const instructorInviteCreated = inngest.createFunction(
	{
		id: `instructor invite created`,
		name: 'Instructor Invite Created',
	},
	{
		event: INSTRUCTOR_INVITE_CREATED_EVENT,
	},
	async ({ event, step }) => {
		requireInviteWorkerEnabled()
		if (await isSuppressedRecipient(event.data.email)) {
			return { status: 'erased' }
		}

		// Checkpoint the random bearer ID and its owner *before* the CB insert.
		// A retry after a lost commit response must reuse the same link.
		const binding = cbJobsOnly()
			? await step.run('Bind CB invite', async () => {
					const userId = await inviteUser(event.data.email)
					if (!userId) throw new NonRetriableError('Instructor invite requires review')
					return { id: nanoid(), userId }
				})
			: null
		const newInviteId = await step.run('create invite', async () => {
			const createdAt = new Date()
			const inviteId = binding?.id ?? nanoid()
			const insert = db.insert(invites).values({
				id: inviteId,
				...(binding
					? {
							userId: binding.userId,
							expiresAt: new Date(createdAt.getTime() + 7 * 24 * 60 * 60 * 1000),
						}
					: {}),
				inviteState: 'INITIATED',
				inviteEmail: event.data.email,
				invitedById: event.data.invitedById,
				createdAt,
			})
			if (binding) {
				await insert.onDuplicateKeyUpdate({ set: { id: sql`${invites.id}` } })
			} else {
				await insert
			}
			return inviteId
		})

		const inviteUrl = `${process.env.COURSEBUILDER_URL}/invites/${newInviteId}`

		await step.run('send the invite email', async () => {
			if (binding) {
				const stored = await db.query.invites.findFirst({ where: eq(invites.id, newInviteId) })
				if (
					!stored ||
					stored.id !== binding.id ||
					stored.userId !== binding.userId ||
					stored.inviteEmail !== event.data.email ||
					stored.invitedById !== event.data.invitedById ||
					stored.inviteState !== 'INITIATED' ||
					stored.canceledAt ||
					!stored.expiresAt ||
					stored.expiresAt <= new Date() ||
					(await inviteUser(stored.inviteEmail)) !== binding.userId
				)
					throw new NonRetriableError('Instructor invite requires review')
			}
			return await sendAnEmail({
				Component: InstructorInviteEmail,
				componentProps: {
					inviteUrl,
				},
				Subject: 'You have been invited to join egghead as an instructor',
				To: event.data.email,
				ReplyTo: process.env.NEXT_PUBLIC_SUPPORT_EMAIL,
				From: process.env.NEXT_PUBLIC_SUPPORT_EMAIL,
				type: 'transactional',
			})
		})

		return {
			email: event.data.email,
		}
	},
)
