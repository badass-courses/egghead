import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ video: vi.fn(), videos: vi.fn(), images: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/server/auth', () => ({ getServerAuthSession: vi.fn() }))
vi.mock('@/lib/image-resource-query', () => ({ getAllImageResources: mocks.images }))
vi.mock('@/lib/video-resource-query', () => ({ getPaginatedVideoResources: mocks.videos }))
vi.mock('@/lib/video-resource-attachments', () => ({}))
vi.mock('@/db', () => ({ db: {}, courseBuilderAdapter: { getVideoResource: mocks.video } }))

import { getAbility } from '@/ability'
import { db } from '@/db'
import { imageResourceRouter } from '@/trpc/api/routers/imageResource'
import { videoResourceRouter } from '@/trpc/api/routers/videoResource'

const role = {
	id: 'r1',
	name: 'contributor',
	description: null,
	active: true,
	createdAt: null,
	updatedAt: null,
	deletedAt: null,
}
const user = {
	id: 'u1',
	email: 'editor@example.test',
	role: 'user' as const,
	memberships: null,
	organizationRoles: [],
	roles: [role],
}
function calls(signedIn: typeof user | null) {
	const context = {
		db,
		session: { user: signedIn, expires: '2099-01-01' },
		ability: getAbility(signedIn ? { user: signedIn } : {}),
		headers: new Headers(),
	}
	const videos = videoResourceRouter.createCaller(context)
	return [
		videos.get({ videoResourceId: 'video' }),
		videos.getPaginated(),
		imageResourceRouter.createCaller(context).getAll(),
	]
}

describe('looking up a video, or listing videos or images', () => {
	beforeEach(() => {
		mocks.video.mockReset().mockResolvedValue({ id: 'video' })
		mocks.videos.mockReset().mockResolvedValue({ data: [] })
		mocks.images.mockReset().mockResolvedValue([])
	})
	it('answers an editor', async () => {
		expect(await Promise.all(calls(user))).toEqual([{ id: 'video' }, { data: [] }, []])
	})
	it.each([
		['signed out', null, 'UNAUTHORIZED'],
		['signed in without a role', { ...user, roles: [] }, 'FORBIDDEN'],
	])('refuses someone %s, and reads nothing', async (_who, signedIn, code) => {
		await Promise.all(
			calls(signedIn).map((call) =>
				expect(call).rejects.toMatchObject({ code }),
			),
		)
		expect(mocks.video).not.toHaveBeenCalled()
		expect(mocks.videos).not.toHaveBeenCalled()
		expect(mocks.images).not.toHaveBeenCalled()
	})
})
