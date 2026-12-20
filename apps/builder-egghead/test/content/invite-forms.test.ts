import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { respondToInvite } from '../../src/app/(user)/invites/[inviteId]/respond-to-invite'
import { POST } from '../../src/app/(user)/invites/respond/route'
import { inviteInstructor } from '../../src/app/admin/instructors/invite/actions'
import { decideAccess } from '../../src/server/access-policy'

const mocks = vi.hoisted(() => ({
	find: vi.fn(),
	lookup: vi.fn(),
	suppressed: vi.fn(),
	admin: vi.fn(),
	write: vi.fn(),
	where: vi.fn(),
	send: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('@/server/require-editor', () => ({ requireAdmin: mocks.admin }))
vi.mock('@/coursebuilder/erasure-suppression', () => ({ isSuppressedRecipient: mocks.suppressed }))
vi.mock('@/db', () => ({
	db: {
		query: {
			invites: { findFirst: mocks.find },
		},
		select: () => ({ from: () => ({ where: () => ({ limit: mocks.lookup }) }) }),
		update: () => ({ set: mocks.write }),
	},
}))
vi.mock('@/db/schema', () => ({ invites: {}, users: {} }))
vi.mock('@/inngest/inngest.server', () => ({ inngest: { send: mocks.send } }))
const origin = 'https://builder.egghead.io'
const inviteId = 'syntheticinvite'
const path = '/invites/respond'
const inviteEmail = 'Invited@example.invalid'
const fresh = {
	id: inviteId,
	inviteEmail,
	inviteState: 'INITIATED',
	expiresAt: new Date(Date.now() + 86400000),
}
const first = { step: 'accept', email: inviteEmail.toLowerCase() } as const
const profile = {
	step: 'profile' as const,
	email: first.email,
	firstName: 'Example',
	lastName: 'Instructor',
	website: '',
	bio: '',
	twitter: '',
	bluesky: '',
	profileImageUrl: 'https://res.cloudinary.com/egghead/image/upload/synthetic.png',
}
function post(input: unknown, headers: Record<string, string> = {}) {
	const req = new Request(origin + path, {
		method: 'POST',
		headers: { origin, 'content-type': 'application/json', ...headers },
		body: JSON.stringify({ inviteId, input }),
	})
	return POST(req)
}
beforeEach(() => {
	vi.resetAllMocks()
	vi.stubEnv('EGGHEAD_BUILDER_CB_JOBS', undefined)
	vi.stubEnv('EGGHEAD_BUILDER_INSTRUCTOR_INVITES', undefined)
	mocks.admin.mockResolvedValue({ userId: 'admin' })
	mocks.find.mockResolvedValue(fresh)
	mocks.write.mockReturnValue({ where: mocks.where })
	mocks.where.mockResolvedValue({ rowsAffected: 1 })
})
afterEach(() => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
})

it('submits both signed-out forms to the handler and navigates only on success', async () => {
	const assign = vi.fn()
	vi.stubGlobal('window', { location: { assign } })
	vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
		expect(url).toBe(path)
		expect(init.method).toBe('POST')
		expect(init.mode).toBe('same-origin')
		expect(init.redirect).toBe('error')
		const headers = new Headers(init.headers)
		headers.set('origin', origin)
		return POST(new Request(origin + url, { ...init, headers }))
	})
	await expect(respondToInvite(inviteId, profile)).rejects.toThrow('Invitation unavailable')
	expect(assign).not.toHaveBeenCalled()
	await respondToInvite(inviteId, first)
	expect(assign).toHaveBeenLastCalledWith('/invites/' + inviteId + '/onboarding')
	mocks.find.mockResolvedValue({ ...fresh, inviteState: 'VERIFIED', acceptedEmail: inviteEmail })
	await respondToInvite(inviteId, profile)
	expect(assign).toHaveBeenLastCalledWith('/invites/' + inviteId + '/onboarding/completed')
	expect(mocks.send).toHaveBeenCalledTimes(1)
})

it('allows a signed-out invitee to accept once and submit a profile only for the verified address', async () => {
	expect(decideAccess(path, { signedIn: false, roles: [], hasBearer: false, post: true })).toBe(
		'allow'
	)
	expect((await post(first)).status).toBe(204)
	expect(mocks.write).toHaveBeenCalledWith({
		acceptedEmail: inviteEmail,
		inviteState: 'VERIFIED',
		confirmedAt: expect.any(Date),
	})
	expect((await post(profile)).status).toBe(409)
	mocks.find.mockResolvedValue({ ...fresh, inviteState: 'VERIFIED', acceptedEmail: inviteEmail })
	expect((await post(first)).status).toBe(409)
	expect((await post({ ...profile, email: 'other@example.invalid' })).status).toBe(409)
	expect((await post(profile)).status).toBe(204)
	expect(mocks.send).toHaveBeenCalledTimes(1)
	expect(mocks.send).toHaveBeenCalledWith(
		expect.objectContaining({
			id: expect.stringMatching(/^instructor-profile-[0-9a-f]{64}$/),
			data: expect.objectContaining({ email: inviteEmail, inviteId }),
		})
	)
})
it('refuses a stale concurrent accept', async () => {
	mocks.where.mockResolvedValue({ rowsAffected: 0 })
	expect((await post(first)).status).toBe(409)
})
it.each([
	null,
	{ ...fresh, id: inviteId.toUpperCase() },
	{ ...fresh, inviteState: 'COMPLETED' },
	{ ...fresh, expiresAt: new Date(0) },
	{ ...fresh, inviteEmail: 'other@example.invalid' },
])('rejects an unknown, completed, expired or wrong-address invitation', async (record) => {
	mocks.find.mockResolvedValue(record)
	expect((await post(first)).status).toBe(409)
	expect((await post(profile)).status).toBe(409)
	expect(mocks.write).not.toHaveBeenCalled()
	expect(mocks.send).not.toHaveBeenCalled()
})
it('accepts same-origin JSON only and requires the expected form fields', async () => {
	expect((await post(first, { origin: 'https://other.invalid' })).status).toBe(403)
	expect((await post(first, { 'content-type': 'text/plain' })).status).toBe(403)
	expect((await post({ ...first, role: 'admin' })).status).toBe(400)
	expect(mocks.find).not.toHaveBeenCalled()
})
it('caps a chunked request without a Content-Length before parsing the invite', async () => {
	const oversized = JSON.stringify({ inviteId, input: first }) + ' '.repeat(32768)
	const request = new Request(origin + path, {
		method: 'POST',
		headers: { origin, 'content-type': 'application/json' },
		body: oversized,
	})
	expect(request.headers.has('content-length')).toBe(false)
	expect((await POST(request)).status).toBe(413)
	expect(mocks.find).not.toHaveBeenCalled()
})
it('accepts the real blank optional fields, default image and uploader output on a verified invite', async () => {
	mocks.find.mockResolvedValue({ ...fresh, inviteState: 'VERIFIED', acceptedEmail: inviteEmail })
	const image =
		'https://res.cloudinary.com/dg3gyk0gu/image/upload/v1566948117/transcript-images/Eggo_Notext.png'
	expect((await post({ ...profile, profileImageUrl: image })).status).toBe(204)
	expect(
		(
			await post({
				...profile,
				website: 'https://example.com',
				twitter: 'test',
				bio: 'example',
				profileImageUrl:
					'https://res.cloudinary.com/dg3gyk0gu/image/upload/v123/profiles/synthetic.jpg',
			})
		).status
	).toBe(204)
	expect(mocks.send.mock.calls[0]?.[0].id).toEqual(mocks.send.mock.calls[1]?.[0].id)
	mocks.find.mockResolvedValue({ ...fresh, inviteState: 'COMPLETED', acceptedEmail: inviteEmail })
	expect((await post(profile)).status).toBe(409)
	expect(mocks.send).toHaveBeenCalledTimes(2)
})
it('returns a form error for a malformed profile image before reading an invite', async () => {
	expect((await post({ ...profile, profileImageUrl: 'malformed' })).status).toBe(400)
	expect(mocks.find).not.toHaveBeenCalled()
	expect(mocks.send).not.toHaveBeenCalled()
})

it('keeps admin initiation available by default, then refuses both forms and initiation while paused', async () => {
	await inviteInstructor(inviteEmail)
	expect(mocks.admin).toHaveBeenCalledOnce()
	expect(mocks.send).toHaveBeenCalledOnce()
	mocks.send.mockClear()
	vi.stubEnv('EGGHEAD_BUILDER_CB_JOBS', 'true')
	await expect(inviteInstructor(inviteEmail)).rejects.toThrow('paused')
	for (const input of [first, profile]) {
		const response = await post(input)
		expect(response.status).toBe(503)
		expect(response.headers.get('cache-control')).toContain('no-store')
	}
	expect(mocks.find).not.toHaveBeenCalled()
	expect(mocks.write).not.toHaveBeenCalled()
	expect(mocks.send).not.toHaveBeenCalled()
})

it('requires the original CB binding on acceptance and again before enqueue', async () => {
	vi.stubEnv('EGGHEAD_BUILDER_CB_JOBS', 'true')
	vi.stubEnv('EGGHEAD_BUILDER_INSTRUCTOR_INVITES', 'true')
	const bound = { ...fresh, userId: 'one' }
	const user = { id: 'one', email: inviteEmail, emailVerified: new Date() }
	mocks.lookup.mockResolvedValue([user])
	expect((await post(first)).status).toBe(409)
	mocks.find.mockResolvedValue(bound)
	mocks.suppressed.mockResolvedValueOnce(true)
	expect((await post(first)).status).toBe(409)
	expect(mocks.write).not.toHaveBeenCalled()
	expect((await post(first)).status).toBe(204)
	mocks.find.mockResolvedValue({ ...bound, inviteState: 'VERIFIED', acceptedEmail: inviteEmail })
	mocks.lookup.mockResolvedValueOnce([{ ...user, id: 'new-owner' }])
	expect((await post(profile)).status).toBe(409)
	expect(mocks.send).not.toHaveBeenCalled()
	expect((await post(profile)).status).toBe(204)
	expect(mocks.send).toHaveBeenCalledOnce()
})

it('rejects a display name or photo that cannot fit on the bound user before enqueue', async () => {
	vi.stubEnv('EGGHEAD_BUILDER_CB_JOBS', 'true')
	vi.stubEnv('EGGHEAD_BUILDER_INSTRUCTOR_INVITES', 'true')
	mocks.find.mockResolvedValue({
		...fresh, userId: 'one', inviteState: 'VERIFIED', acceptedEmail: inviteEmail,
	})
	mocks.lookup.mockResolvedValue([{ id: 'one', email: inviteEmail, emailVerified: new Date() }])
	const longName = { firstName: 'a'.repeat(128), lastName: 'b'.repeat(127) }
	const longPhoto = { profileImageUrl: profile.profileImageUrl.padEnd(256, 'x') }
	expect((await post({ ...profile, ...longName })).status).toBe(400)
	expect((await post({ ...profile, ...longPhoto })).status).toBe(400)
	expect(mocks.send).not.toHaveBeenCalled()
})
