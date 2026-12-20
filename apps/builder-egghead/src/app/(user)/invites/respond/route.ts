import { createHash } from 'node:crypto'
import { and, eq, gt, isNull, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { invites } from '@/db/schema'
import { INSTRUCTOR_INVITE_COMPLETED_EVENT } from '@/inngest/events/instructor-invite-completed'
import { inngest } from '@/inngest/inngest.server'
import { cbJobsOnly, invitesPaused, inviteUser } from '@/lib/invites/invite-identity'
import {
	acceptanceProblem,
	isInviteProfileImage,
	profileCreationProblem,
	userDisplayLimit,
} from '@/lib/invites/invite-rules'

const email = z.string().trim().pipe(z.email().max(254))
const maxBody = 32768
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
		profileImageUrl: z.url().max(2048).refine(isInviteProfileImage),
	}),
])
const submission = z.strictObject({
	inviteId: z.string().regex(/^[a-zA-Z0-9_-]{1,191}$/),
	input: response,
})
const reply = (status: number) =>
	new Response(null, { status, headers: { 'Cache-Control': 'private, no-store' } })

/** A link authorizes only the named, unexpired invite and its original email. */
export async function POST(request: Request) {
	if (
		request.headers.get('origin') !== new URL(request.url).origin ||
		request.headers.get('content-type') !== 'application/json' ||
		request.headers.has('next-action') ||
		request.headers.has('content-encoding')
	)
		return reply(403)
	if (invitesPaused()) return reply(503)
	if (!request.body) return reply(400)
	if (Number(request.headers.get('content-length') ?? '0') > maxBody) return reply(413)
	const chunks: Uint8Array[] = []
	let bytes = 0
	const reader = request.body.getReader()
	try {
		while (true) {
			const { value, done } = await reader.read()
			if (done) break
			bytes += value.byteLength
			if (bytes > maxBody) {
				await reader.cancel().catch(() => {})
				return reply(413)
			}
			chunks.push(value)
		}
	} catch {
		return reply(400)
	} finally {
		reader.releaseLock()
	}
	const parsed = submission.safeParse(
		await new Response(Buffer.concat(chunks)).json().catch(() => null)
	)
	if (!parsed.success) return reply(400)
	const { inviteId, input } = parsed.data
	const invite = await db.query.invites.findFirst({
		where: eq(invites.id, inviteId),
		columns: {
			id: true,
			userId: true,
			inviteEmail: true,
			inviteState: true,
			expiresAt: true,
			acceptedEmail: true,
		},
	})
	// The same invitation must produce the same event ID even on a
	// case-insensitive MySQL collation. Require the exact emailed ID.
	if (!invite || invite.id !== inviteId) return reply(409)
	const local = cbJobsOnly()
	if (local && (
		!invite.userId || !invite.expiresAt ||
		(await inviteUser(invite.inviteEmail)) !== invite.userId
	)) return reply(409)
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
					local && invite.userId
						? and(eq(invites.userId, invite.userId), gt(invites.expiresAt, new Date()))
						: or(isNull(invites.expiresAt), gt(invites.expiresAt, new Date()))
				)
			)
		return reply(result.rowsAffected === 1 ? 204 : 409)
	}
	if (profileCreationProblem(invite, input.email)) return reply(409)
	if (local && (
		input.firstName.length + 1 + input.lastName.length > userDisplayLimit ||
		input.profileImageUrl.length > userDisplayLimit
	)) return reply(400)
	const { step, ...profile } = input
	await inngest.send({
		id: 'instructor-profile-' + createHash('sha256').update(inviteId).digest('hex'),
		name: INSTRUCTOR_INVITE_COMPLETED_EVENT,
		data: { ...profile, email: invite.inviteEmail, inviteId },
	})
	return reply(204)
}
