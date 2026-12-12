import { createHash } from 'node:crypto'
import { and, eq, gt, isNull, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { invites } from '@/db/schema'
import { INSTRUCTOR_INVITE_COMPLETED_EVENT } from '@/inngest/events/instructor-invite-completed'
import { inngest } from '@/inngest/inngest.server'
import { acceptanceProblem, profileCreationProblem } from '@/lib/invites/invite-rules'

const email = z.string().trim().pipe(z.email().max(254))
const response = z.discriminatedUnion('step', [
	z.strictObject({ step: z.literal('accept'), email }),
	z.strictObject({
		step: z.literal('profile'),
		email,
		firstName: z.string().trim().min(1).max(191),
		lastName: z.string().trim().min(1).max(191),
		twitter: z.string().max(191),
		bluesky: z.string().max(191),
		website: z.union([z.literal(''), z.url().max(2048)]),
		bio: z.string().max(8192),
		profileImageUrl: z
			.url()
			.max(2048)
			.refine((url) => new URL(url).origin === 'https://res.cloudinary.com'),
	}),
])
const submission = z.strictObject({ inviteId: z.string().regex(/^[a-zA-Z0-9_-]{1,191}$/), input: response })
const reply = (status: number) =>
	new Response(null, { status, headers: { 'Cache-Control': 'private, no-store' } })

/** A link authorizes only the named, unexpired invite and its original email. */
export async function POST(request: Request) {
	if (
		request.headers.get('origin') !== new URL(request.url).origin ||
		request.headers.get('content-type') !== 'application/json' ||
		request.headers.has('next-action') ||
		Number(request.headers.get('content-length') ?? '0') > 32768
	)
		return reply(403)
	const parsed = submission.safeParse(await request.json().catch(() => null))
	if (!parsed.success) return reply(400)
	const { inviteId, input } = parsed.data
	const invite = await db.query.invites.findFirst({
		where: eq(invites.id, inviteId),
		columns: { inviteEmail: true, inviteState: true, expiresAt: true, acceptedEmail: true },
	})
	if (!invite) return reply(409)
	if (input.step === 'accept') {
		if (acceptanceProblem(invite, input.email)) return reply(409)
		const result = await db
			.update(invites)
			.set({
				inviteState: 'VERIFIED',
				acceptedEmail: invite.inviteEmail,
				confirmedAt: new Date(),
			})
			.where(
				and(
					eq(invites.id, inviteId),
					eq(invites.inviteState, 'INITIATED'),
					eq(invites.inviteEmail, invite.inviteEmail),
					or(isNull(invites.expiresAt), gt(invites.expiresAt, new Date()))
				)
			)
		return reply(result.rowsAffected === 1 ? 204 : 409)
	}
	if (profileCreationProblem(invite, input.email)) return reply(409)
	const { step, ...profile } = input
	await inngest.send({
		id: 'instructor-profile-' + createHash('sha256').update(inviteId).digest('hex'),
		name: INSTRUCTOR_INVITE_COMPLETED_EVENT,
		data: { ...profile, email: invite.inviteEmail, inviteId },
	})
	return reply(204)
}
