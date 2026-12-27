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
	it('keeps a stored number as text, so Save cannot blank it', () => {
		const fields = { affiliateCode: 0, slackChannelId: 42, slackId: 7 }
		expect(accountFormUser({ ...row, fields }).fields).toEqual({
			affiliateCode: '0',
			slackChannelId: '42',
			slackId: '7',
		})
		const profiles = [{ type: 'instructor', fields: { blueSky: 1, twitter: 2, website: 3, bio: 4 } }]
		expect(profileFormUser({ ...row, profiles }).instructor).toEqual({
			blueSky: '1',
			twitter: '2',
			website: '3',
			bio: '4',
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
