import { revalidatePath } from 'next/cache'
import { db } from '@/db'
import { invites, organizationMemberships, profiles, users } from '@/db/schema'
import { INSTRUCTOR_INVITE_COMPLETED_EVENT } from '@/inngest/events/instructor-invite-completed'
import { inngest } from '@/inngest/inngest.server'
import {
	cbJobsOnly,
	completeInvite,
	EGGHEAD_ORGANIZATION_ID,
	requireInviteWorkerEnabled,
	slackAuthor,
} from '@/lib/invites/invite-identity'
import {
	builderUserIdForInvite,
	classifyEggheadLookup,
	type EggheadLookup,
	inviteDerivedId,
} from '@/lib/invites/invite-rails-identity'
import { normalizeSuppressionEmail } from '@egghead/core/erasure-suppression'
import { eq, sql } from 'drizzle-orm'
import { NonRetriableError } from 'inngest'

const TEAM_SLACK_IDS = ['U025C46HVMX', 'U050Q7CM0', 'U030KRULU', 'UDLK3M6JW']

export const instructorInviteCompleted = inngest.createFunction(
	{
		id: `instructor-invite-completed`,
		name: 'Instructor Invite Completed',
	},
	{
		event: INSTRUCTOR_INVITE_COMPLETED_EVENT,
	},
	async ({ event, step, notificationProvider }) => {
		requireInviteWorkerEnabled()
		if (cbJobsOnly()) {
			const userId = await step.run('Complete CB instructor invite', () =>
				completeInvite(event.data),
			)
			revalidatePath(`/invites/${event.data.inviteId}/onboarding/completed`)
			if (process.env.EGGHEAD_BUILDER_INVITE_SLACK === 'true') {
				await step.run('Notify existing instructor channel', async () => {
					const author = await slackAuthor(userId)
					if (!author) return { skipped: 'no instructor Slack channel' }
					const result = await notificationProvider.sendNotification({
						channel: author.channel,
						text: 'Instructor onboarding completed.',
					})
					if (!result.ok) throw new Error('Slack notification failed')
				})
			}
			return { inviteId: event.data.inviteId }
		}

		const {
			addInstructorRoleToEggheadUser,
			addRevenueSplitToEggheadInstructor,
			createEggheadInstructor,
			createEggheadUser,
			getEggheadUserByEmail,
		} = await import('@/lib/egghead')
		const { addRoleToUser } = await import('@/lib/users')
		const invite = await step.run('get instructor invite', async () => {
			return await db.query.invites.findFirst({
				where: eq(invites.id, event.data.inviteId),
				columns: {
					inviteState: true,
					acceptedEmail: true,
					invitedById: true,
				},
			})
		})

		if (
			!invite ||
			invite.inviteState !== 'VERIFIED' ||
			!invite.acceptedEmail ||
			!invite.invitedById
		) {
			throw new NonRetriableError('No valid invite found')
		}

		// Identity comes from the stored, verified invite, never the event: the
		// accepted email names the Rails user and the builder row.
		const { acceptedEmail, invitedById } = invite

		// Resolve and check the Rails identity first, so a Rails failure leaves no
		// builder row behind. Rails answers `{}` when it has no user for the email;
		// only then is one created. A user with a bad id or another email stops here.
		// Each lookup step stores only its classification, never the Rails
		// response, so the invitee's details and billing ids stay out of step state.
		const found: EggheadLookup = await step.run(
			'attempt to get egghead user',
			async () =>
				classifyEggheadLookup(await getEggheadUserByEmail(acceptedEmail), acceptedEmail),
		)
		if (found.kind === 'refuse') {
			throw new NonRetriableError('egghead user does not match the invite')
		}
		// Creating the user sends the invitee a sign-in email, so it is its own
		// step: a retried lookup after it never sends that email again.
		let resolved: EggheadLookup = found
		if (found.kind === 'missing') {
			await step.run('create egghead user', async () => {
				await createEggheadUser(acceptedEmail)
				return { created: true }
			})
			resolved = await step.run('look up created egghead user', async () => {
				const lookup = classifyEggheadLookup(
					await getEggheadUserByEmail(acceptedEmail),
					acceptedEmail,
				)
				// Rails may not show a user it just created yet: retry rather than
				// remember "missing" for good.
				if (lookup.kind === 'missing') {
					throw new Error('Created egghead user is not visible yet')
				}
				return lookup
			})
		}
		if (resolved.kind !== 'found') {
			throw new NonRetriableError('Failed to find/create egghead user')
		}
		const { railsUserId } = resolved

		// Derived from the invite, so every replay and retry uses the same row.
		const id = builderUserIdForInvite(event.data.inviteId)

		await step.run('create builder user for invite', async () => {
			// The row carries the Rails id from birth (the generated
			// `legacyRailsUserId` column reads `fields.legacyRailsUserId`), so the
			// egghead sign-in can prove it. A retry hits the same primary key and
			// changes nothing; a clash on email or Rails id changes nothing either.
			await db
				.insert(users)
				.values({
					id,
					email: acceptedEmail,
					name: `${event.data.firstName} ${event.data.lastName}`,
					image: event.data.profileImageUrl ?? '',
					fields: { legacyRailsUserId: railsUserId },
				})
				.onDuplicateKeyUpdate({ set: { id: sql`${users.id}` } })
			// Exactly this row must now exist with this identity; anything else
			// (an existing account on the email, the Rails id held elsewhere) stops.
			const row = await db.query.users.findFirst({
				where: eq(users.id, id),
				columns: { email: true, legacyRailsUserId: true },
			})
			if (
				!row ||
				row.legacyRailsUserId !== railsUserId ||
				normalizeSuppressionEmail(row.email) !==
					normalizeSuppressionEmail(acceptedEmail)
			) {
				throw new NonRetriableError(
					'builder user for this invite does not carry the invited identity',
				)
			}
			return { id }
		})

		await step.run('add contributor role to user', async () => {
			return await addRoleToUser(id, 'contributor')
		})

		// Membership and profile ids come from the invite too: a retry after an
		// insert committed but its result was lost hits the same key and is a no-op.
		await step.run('add user to egghead organization', async () => {
			await db
				.insert(organizationMemberships)
				.values({
					id: inviteDerivedId(event.data.inviteId, 'organization-membership'),
					organizationId: EGGHEAD_ORGANIZATION_ID,
					userId: id,
					role: 'instructor',
					invitedById,
					createdAt: new Date(),
				})
				.onDuplicateKeyUpdate({
					set: { id: sql`${organizationMemberships.id}` },
				})
		})

		await step.run('create builder instructor profile', async () => {
			await db
				.insert(profiles)
				.values({
					id: inviteDerivedId(event.data.inviteId, 'instructor-profile'),
					userId: id,
					type: 'instructor',
					fields: {
						blueSky: event.data.bluesky || null,
						twitter: event.data.twitter || null,
						website: event.data.website || null,
						bio: event.data.bio || null,
					},
					createdAt: new Date(),
				})
				.onDuplicateKeyUpdate({ set: { id: sql`${profiles.id}` } })
		})

		// Rails grants go only to the checked Rails id resolved above.
		const eggheadInstructorId = await step.run(
			'create egghead instructor',
			async () => {
				return await createEggheadInstructor({
					userId: railsUserId,
					email: acceptedEmail,
					firstName: event.data.firstName,
					lastName: event.data.lastName,
					twitter: event.data.twitter ?? '',
					website: event.data.website ?? '',
					bio: event.data.bio ?? '',
					profileImageUrl: event.data.profileImageUrl ?? '',
				})
			},
		)

		await step.run('add instructor role to egghead user', async () => {
			await addInstructorRoleToEggheadUser({
				userId: railsUserId,
			})
		})

		await step.run('add revenue split to egghead instructor', async () => {
			await addRevenueSplitToEggheadInstructor({
				eggheadInstructorId,
			})
		})

		const inviteUpdate = await step.run(
			'update invite state to completed',
			async () => {
				return await db
					.update(invites)
					.set({
						inviteState: 'COMPLETED',
						completedAt: new Date(),
						userId: id,
					})
					.where(eq(invites.id, event.data.inviteId))
			},
		)

		const slackChannel = await step.run('Create slack channel', async () => {
			const channelName =
				`cc-${event.data.firstName.toLowerCase()}-${event.data.lastName.toLowerCase()}`
					.replace(/[^a-z0-9-]/g, '-')
					.replace(/-+/g, '-')
					.replace(/^-|-$/g, '')

			return await notificationProvider.createChannel({
				name: channelName,
				is_private: true,
			})
		})

		const inviteToChannel = await step.run(
			'Invite to slack channel',
			async () => {
				return await notificationProvider.inviteToChannel({
					channel: slackChannel.channel.id,
					users: TEAM_SLACK_IDS,
					force: true,
				})
			},
		)

		const postEphemeral = await step.run(
			'Post ephemeral message to slack channel',
			async () => {
				return await notificationProvider.postEphemeral({
					channel: slackChannel.channel.id,
					user: 'U050Q7CM0',
					text: `*A new instructor has completed the invite process.*`,
					attachments: [
						{
							text: `Hey (${event.data.email}) :wave: welcome! We'll use this channel to talk about content you want to create. As a first step before starting on a course we like to publish a lesson to get you started. Do you have any ideas for a lesson-sized topic you'd like to cover?`,
						},
					],
				})
			},
		)

		revalidatePath(`/invites/${event.data.inviteId}/onboarding/completed`)

		return {
			inviteId: event.data.inviteId,
		}
	},
)
