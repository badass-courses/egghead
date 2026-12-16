import { describe, expect, it } from 'vitest'

import { isSafeSignInEmail } from '@/server/sign-in-email-guard'

describe('builder sign-in email guard (sec-20261201-001)', () => {
	it('accepts ordinary ASCII addresses, including case and surrounding space', () => {
		expect(isSafeSignInEmail('staff@egghead.io')).toBe(true)
		expect(isSafeSignInEmail('Staff.Member+tag@Example.COM')).toBe(true)
		expect(isSafeSignInEmail('  staff@egghead.io ')).toBe(true)
	})

	it('refuses an accented local-part twin', () => {
		expect(isSafeSignInEmail('stäff@egghead.io')).toBe(false)
	})

	it('refuses an accented domain twin in Unicode form', () => {
		expect(isSafeSignInEmail('staff@égghead.io')).toBe(false)
	})

	it('refuses an IDN domain twin in punycode form, at any label', () => {
		expect(isSafeSignInEmail('staff@xn--gghead-9ua.io')).toBe(false)
		expect(isSafeSignInEmail('staff@mail.XN--gghead-9ua.io')).toBe(false)
	})

	it('refuses control characters, DEL and non-ASCII whitespace, even at the edges', () => {
		expect(isSafeSignInEmail('\tstaff@egghead.io')).toBe(false)
		expect(isSafeSignInEmail('staff@egghead.io\n')).toBe(false)
		expect(isSafeSignInEmail('staff@egghead.io\u00a0')).toBe(false)
		expect(isSafeSignInEmail('\u2003staff@egghead.io')).toBe(false)
		expect(isSafeSignInEmail('staff\u0000@egghead.io')).toBe(false)
		expect(isSafeSignInEmail('staff\u007f@egghead.io')).toBe(false)
		expect(isSafeSignInEmail('staff@egghead.io\u200b')).toBe(false)
	})

	it('refuses missing or malformed addresses', () => {
		expect(isSafeSignInEmail(undefined)).toBe(false)
		expect(isSafeSignInEmail(null)).toBe(false)
		expect(isSafeSignInEmail('')).toBe(false)
		expect(isSafeSignInEmail('no-at-sign')).toBe(false)
		expect(isSafeSignInEmail('@egghead.io')).toBe(false)
		expect(isSafeSignInEmail('staff@')).toBe(false)
		expect(isSafeSignInEmail('st aff@egghead.io')).toBe(false)
	})

	it('refuses an address with more than one @', () => {
		expect(isSafeSignInEmail('staff@evil.example@egghead.io')).toBe(false)
		expect(isSafeSignInEmail('staff@@egghead.io')).toBe(false)
		expect(isSafeSignInEmail('"a@b"@egghead.io')).toBe(false)
	})
})
