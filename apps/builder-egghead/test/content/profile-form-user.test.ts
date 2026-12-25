import { describe, expect, it } from 'vitest'
import { accountFormUser, profileFormUser } from '@/app/(user)/profile/_components/form-user'

const row = {
	id: 'author',
	name: 'Author',
	email: 'author@example.test',
	role: 'contributor',
	emailVerified: null,
	fields: { affiliateCode: 'code', slackId: 'member', stored: 'private' },
	profiles: [
		{ type: 'other', fields: { bio: 'Wrong' } },
		{ type: 'instructor', id: 'p1', fields: { bio: 'Hello', twitter: null, stored: 'private' } },
	],
}

describe('the profile pages send their forms only what they show', () => {
	it('account', () => {
		expect(accountFormUser(row)).toEqual({
			id: 'author',
			name: 'Author',
			email: 'author@example.test',
			fields: { affiliateCode: 'code', slackChannelId: '', slackId: 'member' },
		})
	})
	it('profile', () => {
		expect(profileFormUser(row)).toEqual({
			id: 'author',
			name: 'Author',
			instructor: { blueSky: '', twitter: '', website: '', bio: 'Hello' },
		})
	})
	it.each([null, undefined, {}])('with nothing stored: %s', (fields) => {
		expect(accountFormUser({ ...row, name: null, fields })).toMatchObject({
			name: '',
			fields: { affiliateCode: '', slackChannelId: '', slackId: '' },
		})
		const profiles = [{ type: 'instructor', fields }]
		const blank = { blueSky: '', twitter: '', website: '', bio: '' }
		expect(profileFormUser({ ...row, profiles }).instructor).toEqual(blank)
		expect(profileFormUser({ ...row, name: null, profiles: [] })).toEqual({
			id: 'author',
			name: '',
			instructor: blank,
		})
	})
})
