import type { AdapterSession, VerificationToken } from '@auth/core/adapters'
import { NextRequest } from 'next/server'
import { createElement } from 'react'
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
	invite: vi.fn(),
	searchParams: vi.fn(),
	users: vi.fn(),
	roles: vi.fn(),
	suppressed: vi.fn(),
	lookup: vi.fn(),
	createUser: vi.fn(),
	linkAccount: vi.fn(),
	updateUser: vi.fn(),
	createSession: vi.fn(),
	getSession: vi.fn(),
	token: vi.fn(),
	store: vi.fn(),
	remove: vi.fn(),
	send: vi.fn(),
	later: new Array<() => Promise<void>>(),
}))

vi.mock('next/server', async (load) => ({
	...(await load<typeof import('next/server')>()),
	after: (work: () => Promise<void>) => void fixture.later.push(work),
}))

vi.mock('@/db', () => ({
	db: {
		query: {
			invites: { findFirst: fixture.invite },
			users: { findMany: fixture.users },
			userRoles: { findMany: fixture.roles },
			verificationTokens: { findFirst: fixture.token },
		},
		delete: () => ({ where: fixture.remove }),
	},
	courseBuilderAdapter: {
		createUser: fixture.createUser,
		getUser: vi.fn(),
		getUserByAccount: vi.fn(),
		updateSession: vi.fn(),
		getUserByEmail: fixture.lookup,
		linkAccount: fixture.linkAccount,
		updateUser: fixture.updateUser,
		createVerificationToken: fixture.store,
		createSession: fixture.createSession,
		getSessionAndUser: fixture.getSession,
	},
}))
vi.mock('@/coursebuilder/erasure-suppression', () => ({ isSuppressedRecipient: fixture.suppressed }))
vi.mock('@coursebuilder/utils/send-an-email', () => ({ sendAnEmail: fixture.send }))
vi.mock('@/inngest/inngest.server', () => ({ inngest: { send: vi.fn() } }))
vi.mock('@/env.mjs', () => ({ env: { NEXT_PUBLIC_SITE_TITLE: 'Builder' } }))
vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('@/components/app/layout', () => ({ Layout: 'div' }))
vi.mock('next/navigation', () => ({ useSearchParams: fixture.searchParams }))
vi.mock('@/components/icons', () => ({ Icon: () => null }))
vi.mock('@coursebuilder/ui', () => ({ Button: 'button', Input: 'input', Label: 'label' }))
vi.mock('react-wrap-balancer', () => ({ default: 'span' }))

const origin = 'https://builder.example.test'
const email = 'staff@example.test'
const user = { id: 'editor', email, emailVerified: null, role: 'admin' }
const assignment = (name: string, userId = user.id) => ({
	userId,
	active: true, deletedAt: null,
	role: { name, id: name, active: true, deletedAt: null },
})
let stored: VerificationToken | null
let session: AdapterSession | null
let delivered: string

beforeEach(() => {
	vi.resetAllMocks()
	vi.stubEnv('AUTH_SECRET', 'synthetic-staff-auth-secret')
	vi.stubEnv('AUTH_URL', undefined)
	vi.stubEnv('NEXTAUTH_URL', undefined)
	vi.stubEnv('COURSEBUILDER_URL', origin)
	vi.stubEnv('EGGHEAD_BUILDER_STAFF_PAUSED', undefined)
	vi.spyOn(console, 'error').mockImplementation(() => {})
	fixture.later.length = 0
	stored = null
	session = null
	delivered = ''
	fixture.invite.mockResolvedValue({ inviteState: 'COMPLETED' })
	fixture.searchParams.mockReturnValue(new URLSearchParams())
	fixture.users.mockResolvedValue([user])
	fixture.roles.mockResolvedValue([assignment('admin')])
	fixture.lookup.mockResolvedValue(user)
	fixture.suppressed.mockResolvedValue(false)
	fixture.store.mockImplementation((token: VerificationToken) => {
		stored = token
		return token
	})
	fixture.token.mockImplementation(() => stored)
	fixture.remove.mockImplementation(() => {
		if (!stored || stored.expires <= new Date()) return { rowsAffected: 0 }
		stored = null
		return { rowsAffected: 1 }
	})
	fixture.send.mockImplementation(({ componentProps }: { componentProps: { url: string } }) => {
		delivered = componentProps.url
		return { ErrorCode: 0 }
	})
	fixture.createSession.mockImplementation((value: AdapterSession) => {
		session = value
		return value
	})
	fixture.getSession.mockImplementation(() => session && { session, user })
})

afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	expect(fixture.createUser).not.toHaveBeenCalled()
	expect(fixture.linkAccount).not.toHaveBeenCalled()
	expect(fixture.updateUser).not.toHaveBeenCalled()
})

function cookies(response: Response) {
	return response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ')
}

// Drive the actual route handlers, including Auth.js CSRF and link hashing.
async function askForLink(callbackUrl = '/', address = email, headers: Record<string, string> = {}) {
	const { GET, POST } = await import('@/server/auth')
	const csrf = await GET(new NextRequest(origin + '/api/auth/csrf'))
	const { csrfToken } = await csrf.json()
	return POST(new NextRequest(origin + '/api/auth/signin/staff', {
		method: 'POST',
		headers: { cookie: cookies(csrf), 'content-type': 'application/x-www-form-urlencoded', ...headers },
		body: new URLSearchParams({ email: address, csrfToken, callbackUrl }),
	}))
}

/** What Next runs once the answer is out. */
async function finish() {
	for (const work of fixture.later.splice(0)) await work()
}

async function requestLink(...request: Parameters<typeof askForLink>) {
	const response = await askForLink(...request)
	await finish()
	return response
}

async function redeem(url = delivered) {
	const { GET } = await import('@/server/auth')
	return GET(new NextRequest(url))
}

it('offers only staff sign-in with no mode setting', async () => {
	const { GET } = await import('@/server/auth')
	const providers = async () => Object.keys(await (await GET(new NextRequest(origin + '/api/auth/providers'))).json())
	expect(await providers()).toEqual(['staff'])
})

it('shows the same address and instructions with or without staff access', async () => {
	const { GET } = await import('@/server/auth')
	const { proxy } = await import('@/proxy')
	const { default: CheckYourEmail } = await import('@/app/(user)/check-your-email/page')
	async function followLinkRequest() {
		// next-auth/react navigates to the URL returned by the sign-in POST.
		const response = await requestLink('/', email, { 'X-Auth-Return-Redirect': '1' })
		const { url } = await response.json()
		const verify = new NextRequest(url)
		expect((await proxy(verify))?.headers.get('x-middleware-next')).toBe('1')
		const redirect = await GET(verify)
		expect(redirect.status).toBe(302)
		const destination = new URL(redirect.headers.get('location') ?? '', url)
		expect(destination.href).toBe(origin + '/check-your-email?provider=staff&type=email')
		expect((await proxy(new NextRequest(destination)))?.headers.get('x-middleware-next')).toBe('1')
		fixture.searchParams.mockReturnValue(destination.searchParams)
		return renderToStaticMarkup(createElement(CheckYourEmail))
	}

	const staff = await followLinkRequest()
	fixture.roles.mockResolvedValue([])
	expect(await followLinkRequest()).toBe(staff)
	fixture.users.mockResolvedValue([])
	expect(await followLinkRequest()).toBe(staff)
	expect(fixture.send).toHaveBeenCalledOnce()
	expect(staff).not.toContain(email)
	expect(staff).toContain('If this email address has access to the builder')
	expect(staff).toContain('works once and expires in 15 minutes')
	expect(staff).toContain('after a few minutes')
	expect(staff).toContain('spam folder')
	expect(staff).toContain('href="mailto:support@egghead.io"')
})

it('offers the same support link for staff sign-in errors', async () => {
	const { default: login } = await import('@/app/(user)/login/page')
	fixture.searchParams.mockReturnValue(new URLSearchParams('error=Verification'))
	const html = renderToStaticMarkup(await login())
	expect(html).toContain('role="alert"')
	expect(html).not.toContain('Verification')
	expect(html).toContain('href="mailto:support@egghead.io"')
})

it.each([
	['a refused key', { ErrorCode: 10, Message: `No valid token for ${email}` }, 10],
	['an inactive address', { ErrorCode: 406, Message: `${email} is inactive`, To: email }, 406],
	['an answer without a number', { status: 'erased' }, 'none'],
	['an answer it can’t read', { ErrorCode: `10 ${email}` }, 'none'],
	['no answer', null, 'none'],
])('logs only Postmark’s number for %s', async (_, answer, code) => {
	fixture.send.mockResolvedValue(answer)
	await requestLink()
	expect(vi.mocked(console.error).mock.calls).toEqual([
		['Builder staff sign-in mail was not accepted, ErrorCode', code],
	])
})

const troubles = {
	'the mail is refused': () => fixture.send.mockResolvedValue({ ErrorCode: 406 }),
	'the mail can’t be sent': () => fixture.send.mockRejectedValue(new Error(`No answer for ${email}`)),
	'the link can’t be stored': () => fixture.store.mockRejectedValue(new Error(`No row for ${email}`)),
}

it.each(Object.entries(troubles))('gives every address the same answer when %s', async (_, trouble) => {
	trouble()
	const staff = await requestLink()
	expect(console.error).toHaveBeenCalledOnce()
	expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(email)
	fixture.users.mockResolvedValue([])
	const unknown = await requestLink()
	const seen = (response: Response) => [response.status, response.headers.get('location'),
		response.headers.getSetCookie().map((cookie) => cookie.split('=')[0])]
	expect(seen(staff)).toEqual(seen(unknown))
	expect(staff.headers.get('location')).toContain('/verify-request')
})

it('answers before it stores the link or sends the mail', async () => {
	const response = await askForLink()
	expect(response.headers.get('location')).toContain('/verify-request')
	expect(fixture.store).not.toHaveBeenCalled()
	expect(fixture.send).not.toHaveBeenCalled()
	await finish()
	expect(fixture.store).toHaveBeenCalledOnce()
	expect(fixture.send).toHaveBeenCalledOnce()
})

it('sends nothing when the link can’t be stored', async () => {
	troubles['the link can’t be stored']()
	await requestLink()
	expect(fixture.send).not.toHaveBeenCalled()
})

it('logs nothing when Postmark takes the mail', async () => {
	await requestLink()
	expect(fixture.send).toHaveBeenCalledOnce()
	expect(console.error).not.toHaveBeenCalled()
})

it('renders staff and paused modes on the login page', async () => {
	const { default: page } = await import('@/app/(user)/login/page')
	async function screen() {
		const stream = await renderToReadableStream(await page())
		await stream.allReady
		return (await new Response(stream).text()).replaceAll('<!-- -->', '')
	}

	const native = await screen()
	expect(native).toContain('type="email"')
	expect(native).not.toContain('sign in with egghead')

	vi.stubEnv('EGGHEAD_BUILDER_STAFF_PAUSED', 'true')
	const paused = await screen()
	expect(paused).toContain('temporarily paused')
	expect(paused).not.toContain('<button')
	expect(paused).not.toContain('type="email"')
})

it.each(['admin', 'contributor'])('signs in an active %s exactly once and rechecks the session', async (role) => {
	fixture.roles.mockResolvedValue([assignment(role)])
	const response = await requestLink()
	expect(response.headers.get('location')).toContain('/verify-request')
	expect(fixture.send).toHaveBeenCalledOnce()
	expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ To: email }))
	const [first, second] = await Promise.all([redeem(), redeem()])
	const success = [first, second].filter((result) => result.headers.get('location') === origin + '/')
	expect(success).toHaveLength(1)
	expect(fixture.createSession).toHaveBeenCalledOnce()
	expect(session?.userId).toBe(user.id)
	await redeem()
	expect(fixture.createSession).toHaveBeenCalledOnce()

	const { GET } = await import('@/server/auth')
	const headers = { cookie: cookies(success[0] ?? first), host: new URL(origin).host }
	const readSession = async () => (await GET(new NextRequest(origin + '/api/auth/session', { headers }))).json()
	expect(await readSession()).toMatchObject({ user: { id: user.id, role: 'user', roles: [{ name: role }] } })
	const { proxy } = await import('@/proxy')
	const builderHome = () => proxy(new NextRequest(origin + '/', { headers }), {})
	expect((await builderHome())?.headers.get('x-middleware-next')).toBe('1')
	vi.stubEnv('EGGHEAD_BUILDER_STAFF_PAUSED', 'true')
	expect((await builderHome())?.headers.get('x-middleware-next')).toBe('1')
	const save = new NextRequest(origin + '/', { method: 'POST', headers })
	expect((await proxy(save, {}))?.status).toBe(503)
	vi.stubEnv('EGGHEAD_BUILDER_STAFF_PAUSED', undefined)
	fixture.roles.mockResolvedValue([{ ...assignment(role), active: false }])
	expect(await readSession()).toBeNull()
	expect((await builderHome())?.headers.get('location')).toContain('/login')
})

it('keeps each staff link with its own request when two sign-ins overlap', async () => {
	const other = { ...user, id: 'second', email: 'second@example.test' }
	function staff(row: typeof user) {
		fixture.users.mockResolvedValue([row])
		fixture.lookup.mockResolvedValue(row)
		fixture.roles.mockResolvedValue([assignment('admin', row.id)])
	}

	// Finish the second request while the first is still storing its link.
	fixture.store.mockImplementationOnce(async (value: VerificationToken) => {
		staff(other)
		await requestLink('/activate', other.email)
		staff(user)
		return value
	})
	await requestLink('/')

	const deliveries = fixture.send.mock.calls.map(([mail]) => {
		const link = new URL(mail.componentProps.url)
		return [mail.To, link.searchParams.get('email'), link.searchParams.get('callbackUrl')]
	})
	expect(deliveries).toEqual([
		[other.email, other.email, origin + '/activate'],
		[email, email, origin + '/'],
	])
})

it('refuses expired links', async () => {
	await requestLink()
	if (!stored) throw new Error('Missing verification row')
	stored.expires = new Date(0)
	await redeem()
	expect(session).toBeNull()
})

const denials = {
	'erased address': () => fixture.suppressed.mockResolvedValue(true),
	'unknown address': () => fixture.users.mockResolvedValue([]),
	'ambiguous address': () => fixture.users.mockResolvedValue([user, { ...user, id: 'other' }]),
	'collation twin': () => fixture.users.mockResolvedValue([{ ...user, email: 'stáff@example.test' }]),
	'mismatched adapter identity': () => fixture.lookup.mockResolvedValue({ ...user, id: 'other' }),
	'another user’s assignment': () => fixture.roles.mockResolvedValue([assignment('admin', 'other')]),
	'paid learner': () => fixture.roles.mockResolvedValue([assignment('pro')]),
	'stale scalar admin': () => fixture.roles.mockResolvedValue([]),
	'revoked assignment': () => fixture.roles.mockResolvedValue([{ ...assignment('admin'), deletedAt: new Date() }]),
	'inactive role': () => fixture.roles.mockResolvedValue([{ ...assignment('admin'), role: { ...assignment('admin').role, active: false } }]),
}

it.each(Object.entries(denials))('refuses %s at issuance and redemption', async (_, deny) => {
	const eligible = await requestLink()
	expect(delivered).toBeTruthy()
	deny()
	const refused = await requestLink()
	expect(refused.headers.get('location')).toBe(eligible.headers.get('location'))
	expect(fixture.send).toHaveBeenCalledOnce()
	expect(fixture.store).toHaveBeenCalledOnce()
	await redeem()
	expect(session).toBeNull()
})

it('cannot move a link to a new staff owner of the same address', async () => {
	await requestLink()
	const replacement = { ...user, id: 'replacement' }
	fixture.users.mockResolvedValue([replacement])
	fixture.lookup.mockResolvedValue(replacement)
	fixture.roles.mockResolvedValue([assignment('admin', replacement.id)])
	await redeem()
	expect(session).toBeNull()
})

it('refuses registration if the identity disappears during Auth.js’s second lookup', async () => {
	await requestLink()
	fixture.lookup.mockResolvedValueOnce(user).mockResolvedValueOnce(user).mockResolvedValue(null)
	await redeem()
	expect(await fixture.lookup.mock.results.at(-1)?.value).toBeNull()
	expect(session).toBeNull()
})

it('withholds delivery if the assignment changes while storing the token', async () => {
	fixture.store.mockImplementation((value: VerificationToken) => {
		fixture.roles.mockResolvedValue([])
		return value
	})
	await requestLink()
	expect(fixture.send).not.toHaveBeenCalled()
})

it.each(['https://other.example.test/', '//other.example.test/', '/\\other.example.test/'])(
	'refuses a foreign callback at request and redemption (%s)', async (foreign) => {
		await requestLink(foreign)
		expect(fixture.send).not.toHaveBeenCalled()
		await requestLink()
		const link = new URL(delivered)
		link.searchParams.set('callbackUrl', foreign)
		const response = await redeem(link.href)
		expect(response.headers.get('location')).not.toContain('other.example.test')
		expect(session).toBeNull()
	}
)

it('refuses a new link and an outstanding callback during the staff pause', async () => {
	await requestLink()
	vi.stubEnv('EGGHEAD_BUILDER_STAFF_PAUSED', 'true')
	expect((await requestLink()).status).toBe(503)
	expect((await redeem()).status).toBe(503)
	expect(fixture.send).toHaveBeenCalledOnce()
	expect(session).toBeNull()
})

it('refuses a different request origin even without a callback parameter', async () => {
	await requestLink()
	const link = new URL(delivered)
	link.hostname = 'other.example.test'
	link.searchParams.delete('callbackUrl')
	expect((await redeem(link.href)).status).toBe(400)
	expect(session).toBeNull()
})

it('refuses a changed token without burning the original link', async () => {
	await requestLink()
	const link = new URL(delivered)
	link.searchParams.set('token', 'not-the-issued-token')
	await redeem(link.href)
	expect(session).toBeNull()
	expect(fixture.remove).not.toHaveBeenCalled()
	await redeem()
	expect(fixture.createSession).toHaveBeenCalledOnce()
})

it('checks CSRF before issuing a link', async () => {
	const { POST } = await import('@/server/auth')
	await POST(new NextRequest(origin + '/api/auth/signin/staff', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ email }),
	}))
	expect(fixture.store).not.toHaveBeenCalled()
	expect(fixture.send).not.toHaveBeenCalled()
})
