type Input =
	| { step: 'accept'; email: string }
	| {
			step: 'profile'
			email: string
			firstName: string
			lastName: string
			twitter: string
			website: string
			bio: string
			bluesky: string
			profileImageUrl: string
	  }

export async function respondToInvite(inviteId: string, input: Input) {
	const path = '/invites/' + encodeURIComponent(inviteId)
	const response = await fetch('/invites/respond', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ inviteId, input }),
		redirect: 'error',
		mode: 'same-origin',
	})
	if (response.status !== 204) throw new Error('Invitation unavailable')
	window.location.assign(path + (input.step === 'accept' ? '/onboarding' : '/onboarding/completed'))
}
