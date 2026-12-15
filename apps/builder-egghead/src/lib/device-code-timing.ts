/**
 * Plain wording for when a device code was requested and when it expires, for
 * the /activate confirm step. A code someone else requested and sent you is
 * the phishing case; its age is the tell, so the confirm step shows it.
 */

export type DeviceCodeTiming =
	| { state: 'expired' }
	| { state: 'open'; requested: string | null; expires: string }

const minutesText = (n: number) => (n === 1 ? '1 minute' : `${n} minutes`)

export function describeDeviceCodeTiming(
	grant: { createdAt: Date | null; expires: Date },
	now: Date,
): DeviceCodeTiming {
	const left = grant.expires.getTime() - now.getTime()
	if (!(left > 0)) return { state: 'expired' }

	// Rows from before createdAt was stamped have none: show the expiry only.
	let requested: string | null = null
	if (grant.createdAt) {
		const ago = Math.floor((now.getTime() - grant.createdAt.getTime()) / 60_000)
		requested = ago < 1 ? 'just now' : `${minutesText(ago)} ago`
	}

	return {
		state: 'open',
		requested,
		expires: `in ${minutesText(Math.max(1, Math.ceil(left / 60_000)))}`,
	}
}
