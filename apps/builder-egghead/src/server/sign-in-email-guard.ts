/**
 * sec-20261201-001 stopgap. CB main compares `egghead_User.email` under an
 * accent-insensitive collation, and the egghead provider links accounts by
 * email. An accented or IDN (punycode `xn--`) twin of a staff address would
 * therefore link into that staff member's row. Refuse such addresses at
 * sign-in until linking moves to the Rails user id. No staff address uses them.
 */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/

export function isSafeSignInEmail(email: unknown): boolean {
	if (typeof email !== 'string') return false
	// Strip only ASCII spaces; String#trim would also strip tabs, newlines and
	// Unicode whitespace, which must be refused, not ignored.
	const trimmed = email.replace(/^ +| +$/g, '')
	if (!PRINTABLE_ASCII.test(trimmed)) return false
	// Exactly one @, with a non-empty local part and domain around it.
	const at = trimmed.indexOf('@')
	if (at <= 0 || at === trimmed.length - 1 || trimmed.indexOf('@', at + 1) !== -1)
		return false
	const labels = trimmed.slice(at + 1).toLowerCase().split('.')
	return !labels.some((label) => label.startsWith('xn--'))
}
