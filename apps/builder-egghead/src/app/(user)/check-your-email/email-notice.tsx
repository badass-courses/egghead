'use client'

import { useEffect } from 'react'
import toast from 'react-hot-toast'

export function EmailNotice() {
	useEffect(() => {
		toast.success('Check your email', { icon: '✉️' })
	}, [])

	return (
		<p data-message="">
			A login link will be sent to your email! Use it and you&apos;ll be
			able to access your account.
		</p>
	)
}
