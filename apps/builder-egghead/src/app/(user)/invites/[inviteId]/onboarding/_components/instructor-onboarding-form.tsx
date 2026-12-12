'use client'

import { useState } from 'react'
import Image from 'next/image'

import { Button, Input, Label, Textarea, useToast } from '@coursebuilder/ui'

import { respondToInvite } from '../../respond-to-invite'
import { CloudinaryUploadButton } from './cloudinary-profile-uploader'

interface InstructorOnboardingFormProps {
	inviteId: string
	acceptedEmail: string
}

export function InstructorOnboardingForm({
	inviteId,
	acceptedEmail,
}: InstructorOnboardingFormProps) {
	const [isSubmitting, setIsSubmitting] = useState(false)
	const [imageUrl, setImageUrl] = useState(
		'https://res.cloudinary.com/dg3gyk0gu/image/upload/v1566948117/transcript-images/Eggo_Notext.png',
	)
	const { toast } = useToast()

	async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault()
		setIsSubmitting(true)

		const formData = new FormData(e.currentTarget)

		try {
			await respondToInvite(inviteId, {
				step: 'profile',
				firstName: formData.get('firstName') as string,
				lastName: formData.get('lastName') as string,
				email: acceptedEmail,
				twitter: formData.get('twitter') as string,
				bluesky: formData.get('bluesky') as string,
				website: formData.get('website') as string,
				bio: formData.get('bio') as string,
				profileImageUrl: imageUrl,
			})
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
			<div className="space-y-4">
				<div className="grid grid-cols-2 gap-4">
					<div className="space-y-2">
						<Label htmlFor="firstName">First name *</Label>
						<Input
							id="firstName"
							name="firstName"
							required
							disabled={isSubmitting}
						/>
					</div>
					<div className="space-y-2">
						<Label htmlFor="lastName">Last name *</Label>
						<Input
							id="lastName"
							name="lastName"
							required
							disabled={isSubmitting}
						/>
					</div>
				</div>

				<div className="space-y-2">
					<Label htmlFor="email">egghead.io User email *</Label>
					<Input
						id="email"
						name="email"
						type="email"
						defaultValue={acceptedEmail}
						required
						disabled={true}
					/>
				</div>

				<div className="space-y-2">
					<Label htmlFor="twitter">Twitter</Label>
					<Input id="twitter" name="twitter" disabled={isSubmitting} />
				</div>

				<div className="space-y-2">
					<Label htmlFor="bluesky">BlueSky</Label>
					<Input id="bluesky" name="bluesky" disabled={isSubmitting} />
				</div>

				<div className="space-y-2">
					<Label htmlFor="website">Website</Label>
					<Input
						id="website"
						name="website"
						type="url"
						disabled={isSubmitting}
					/>
				</div>

				<div className="space-y-2">
					<Label htmlFor="bio">Bio short</Label>
					<Textarea
						id="bio"
						name="bio"
						placeholder="Please tell us a bit about yourself. What do you like to do?"
						className="h-32"
						disabled={isSubmitting}
					/>
				</div>

				<div className="flex w-full items-center gap-4">
					<Image
						src={imageUrl}
						alt="Instructor profile image"
						width={75}
						height={75}
					/>

					<CloudinaryUploadButton
						dir="instructor-images"
						id={inviteId}
						onImageUploadedAction={setImageUrl}
					/>
				</div>
			</div>

			<Button type="submit" disabled={isSubmitting}>
				{isSubmitting ? 'Creating Profile...' : 'Create Profile'}
			</Button>
		</form>
	)
}
