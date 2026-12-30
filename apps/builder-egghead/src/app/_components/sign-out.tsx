'use client'

import { signOut } from 'next-auth/react'

export function SignOut() {
	return (
		<button
			type="button"
			className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
			onClick={() => void signOut({ redirectTo: '/login' })}
		>
			Sign out
		</button>
	)
}
