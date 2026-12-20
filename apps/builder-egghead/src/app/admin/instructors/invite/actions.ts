'use server'

import { INSTRUCTOR_INVITE_CREATED_EVENT } from '@/inngest/events/instructor-invite-created'
import { inngest } from '@/inngest/inngest.server'
import { invitesPaused } from '@/lib/invites/invite-identity'
import { requireAdmin } from '@/server/require-editor'
import { z } from 'zod'

export async function inviteInstructor(rawEmail: unknown) {
	const { userId } = await requireAdmin()
	if (invitesPaused()) throw new Error('Instructor invitations are paused')
	const email = z.string().trim().email().parse(rawEmail)

	await inngest.send({
		name: INSTRUCTOR_INVITE_CREATED_EVENT,
		data: {
			email,
			invitedById: userId,
		},
	})
}
