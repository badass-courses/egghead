import { readdirSync } from 'node:fs'
import { NextRequest } from 'next/server'
import { afterEach, expect, it, vi } from 'vitest'
import { proxy } from '@/proxy'

const viewer = vi.hoisted(() => ({ signedIn: false, sessions: 0 }))
vi.mock('@/server/auth', () => ({
	auth: (handler: (request: NextRequest) => unknown) => (request: NextRequest) => {
		viewer.sessions++
		const user = { id: 'writer', roles: [{ name: 'contributor' }] }
		return handler(Object.assign(request, { auth: viewer.signedIn ? { user } : null }))
	},
}))

afterEach(() => {
	viewer.signedIn = false
	viewer.sessions = 0
	vi.unstubAllEnvs()
})

const request = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) =>
	proxy(new NextRequest(new URL(path, 'https://builder.egghead.io'), init))

const bookmarks = [
	'/posts', '/posts/new', '/posts/a/edit', '/posts/a/edit/transcript',
	'/a-lesson~abcd', '/draft-slug', '/made-up', '/q', '/prompts', '/prompts/new', '/prompts/b', '/prompts/b/edit',
	'/events', '/events/new', '/admin/events', '/admin/events/c/edit',
	'/admin', '/admin/tags', '/admin/instructors', '/admin/instructors/invite',
	'/profile/d', '/profile/account/d', '/invites/e', '/invites/e/onboarding',
	'/invites/e/onboarding/completed', '/invites/respond',
]

it('gives every editor bookmark the same plain Support page without reading a session', async () => {
	const pages = new Set<string>()
	for (const path of bookmarks) {
		for (const signedIn of [false, true]) {
			viewer.signedIn = signedIn
			const response = await request(path + '?title=Private')
			expect(response?.status, path).toBe(200)
			expect(response?.headers.get('content-type'), path).toContain('text/html')
			const html = await response?.text()
			expect(html).toContain('href="mailto:support@egghead.io"')
			expect(html?.split('<body>')[1]?.replace(/<[^>]*>/g, '').trim())
				.toBe('Publishing now goes through support@egghead.io.')
			pages.add(html ?? '')
		}
	}
	expect(pages.size).toBe(1)
	expect(viewer.sessions).toBe(0)
})

it('keeps the tag writer and retires the tag list and invitation handler', () => {
	const files = readdirSync('src/app', { recursive: true, encoding: 'utf8' })
		.map((path) => path.replace(/\([^)]+\)\//g, ''))
	expect(files).toContain('api/tags/[postId]/route.ts')
	expect(files).not.toContain('api/tags/route.ts')
	expect(files).not.toContain('invites/respond/route.ts')
})

it('leaves each service handler to its own route', async () => {
	viewer.signedIn = true
	for (const path of [
		'/api/auth/session', '/api/trpc/deviceVerification.verify',
		'/oauth/.well-known/openid-configuration', '/oauth/device/code', '/oauth/register',
		'/oauth/token', '/oauth/revoke', '/oauth/userinfo', '/api/content-mcp', '/api/posts',
		'/api/tags/post', '/api/uploads/new', '/api/uploads/signed-url',
		'/api/videos/video', '/api/og', '/api/og/example', '/api/mux', '/api/mux/captions',
		'/api/mux/webhook', '/api/uploadthing', '/api/coursebuilder/webhook/deepgram',
		'/api/inngest', '/api/cron', '/api/workshop-mcp', '/api/egghead/membership',
		'/api/egghead/membership-setup',
	]) {
		expect((await request(path))?.headers.get('x-middleware-next'), path).toBe('1')
	}
})

it('keeps the login, device, machine and file routes and guards writes', async () => {
	for (const path of [
		'/login', '/check-your-email', '/privacy', '/robots.txt', '/api/auth/session',
		'/oauth/device/code', '/api/mux/webhook', '/api/inngest',
		...readdirSync('public').map((file) => '/' + file),
	]) {
		expect((await request(path))?.headers.get('x-middleware-next'), path).toBe('1')
	}
	for (const path of ['/', '/activate', '/activate/success', '/activate/failure', '/admin/unknown']) {
		expect((await request(path))?.headers.get('location'), path).toContain('/login?callbackUrl=')
	}
	expect((await request('/posts', { method: 'HEAD' }))?.headers.get('location')).toContain('/login')
	expect((await request('/api/posts'))?.status).toBe(401)
	expect((await request('/posts/x/edit', { method: 'POST' }))?.status).toBe(401)
	expect((await request('/posts', { headers: { 'next-action': 'save' } }))?.status).toBe(401)
	vi.stubEnv('EGGHEAD_BUILDER_STAFF_PAUSED', 'true')
	expect((await request('/posts/x/edit', { method: 'POST' }))?.status).toBe(503)
	expect((await request('/posts/x/edit'))?.status).toBe(200)
})
