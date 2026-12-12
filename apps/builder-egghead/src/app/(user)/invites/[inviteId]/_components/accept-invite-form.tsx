'use client'

import { useState } from 'react'

import { Button, Input, Label, useToast } from '@coursebuilder/ui'

import { respondToInvite } from '../respond-to-invite'

interface AcceptInviteFormProps {
	inviteId: string
	inviteEmail: string
}

export function AcceptInviteForm({
	inviteId,
	inviteEmail,
}: AcceptInviteFormProps) {
	const [email, setEmail] = useState(inviteEmail)
	const [isSubmitting, setIsSubmitting] = useState(false)
	const { toast } = useToast()

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault()
		setIsSubmitting(true)

		try {
			await respondToInvite(inviteId, { step: 'accept', email })
		} catch {
			toast({
				title: 'Error',
				description: 'Failed to save your invitation. Please try again.',
				variant: 'destructive',
			})
		} finally {
			setIsSubmitting(false)
		}
	}

	return (
		<form onSubmit={onSubmit} className="space-y-6">
			<div className="space-y-2">
				<Label htmlFor="email">Email</Label>
				<p className="text-sm text-gray-500">
					Please enter the email address you would like to use as your
					instructor account for egghead. We've pre-filled this with the email
					address you were invited with.
				</p>
				<Input
					id="email"
					type="email"
					value={email}
					onChange={(e) => setEmail(e.target.value)}
					required
					disabled={isSubmitting}
				/>
			</div>
			<Button type="submit" disabled={isSubmitting}>
				{isSubmitting ? 'Accepting...' : 'Accept Invitation'}
			</Button>
		</form>
	)
}
