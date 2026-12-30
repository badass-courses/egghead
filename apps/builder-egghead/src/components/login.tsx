'use client'

import * as React from 'react'
import { useSearchParams } from 'next/navigation'
import { env } from '@/env.mjs'
import type { Provider } from '@/server/auth'
import { signIn } from 'next-auth/react'
import toast from 'react-hot-toast'
import Balancer from 'react-wrap-balancer'

import { Button, Input, Label } from '@coursebuilder/ui'

import { Icon } from './icons'
import { StaffSupportLink } from './staff-support-link'

export type LoginTemplateProps = {
	csrfToken: string
	mode: 'native' | 'rails' | 'paused'
	providers: Record<string, Provider> | null
	image?: React.ReactElement
	title?: string
	subtitle?: string
}

export const Login: React.FC<React.PropsWithChildren<LoginTemplateProps>> = ({
	mode,
	providers = {},
	image,
	title,
	subtitle,
}) => {
	const [sending, setSending] = React.useState(false)
	const searchParams = useSearchParams()

	const callbackUrl = searchParams.get('callbackUrl') || '/'
	const message = searchParams.get('message')
	const error = searchParams.get('error')

	React.useEffect(() => {
		if (mode !== 'rails') return
		if (message) {
			toast.error(message, {
				icon: '⛔️',
			})
		}
		if (error) {
			switch (error) {
				case 'OAuthAccountNotLinked':
					toast.error(
						'Github account NOT connected. Is it already linked? Try logging out and logging in with Github to check.',
						{
							icon: '⛔️',
						},
					)
					break
			}
		}
	}, [message, error, mode])

	const eggheadProvider = providers?.egghead

	return (
		<main data-login-template="">
			{image ? image : null}
			<h1 data-title="">
				<Balancer>
					{title ? title : `Log in to ${env.NEXT_PUBLIC_SITE_TITLE}`}
				</Balancer>
				{subtitle && <span data-subtitle="">{subtitle}</span>}
			</h1>
			{mode === 'paused' ? (
				<p role="status">Staff sign-in is temporarily paused. Please try again later.</p>
			) : mode === 'native' ? (
				<form
					data-providers-container=""
					className="max-sm:px-5"
					onSubmit={async (event) => {
						event.preventDefault()
						const email = new FormData(event.currentTarget).get('email')
						setSending(true)
						try {
							// Auth.js can fall back to the supplied destination if the
							// server pauses sign-in while this form is open.
							const target = new URL(callbackUrl, window.location.origin)
							if (target.origin !== window.location.origin || target.username || target.password ||
								target.protocol !== window.location.protocol) {
								toast.error('Please sign in from Builder.')
								return
							}
							await signIn('staff', { email, callbackUrl: target.href })
						} catch {
							toast.error('Could not request a sign-in link. Please try again.')
						} finally {
							setSending(false)
						}
					}}
				>
					{error && (
						<p role="alert" className="pb-3 text-pretty">
							We couldn’t sign you in. Request a new link or email <StaffSupportLink />.
						</p>
					)}
					<Label htmlFor="staff-email">Staff email address</Label>
					<Input id="staff-email" name="email" type="email" autoComplete="email" required />
					<Button data-button="" type="submit" disabled={sending}>
						{sending ? 'Sending…' : 'Email me a sign-in link'}
					</Button>
				</form>
			) : (
				<>
					{error === 'Verification' ? (
						<p data-verification-error="">
							<Balancer>
								That sign in link is no longer valid. It may have been used already
								or it may have expired. Please request a new log in link below.{' '}
								<a
									className="text-primary underline"
									href={`mailto:${env.NEXT_PUBLIC_SUPPORT_EMAIL}`}
								>
									Click here to email us
								</a>{' '}
								if you need help.
							</Balancer>
						</p>
					) : null}

					<div data-providers-container="">
						{eggheadProvider ? (
							<Button
								data-button=""
								variant="outline"
								onClick={() =>
									signIn(eggheadProvider.id, {
										callbackUrl,
									})
								}
							>
								<Icon
									className="mr-2 flex items-center justify-center"
									name="egghead"
									size="32"
								/>
								sign in with {eggheadProvider.name}
							</Button>
						) : null}
					</div>
				</>
			)}
		</main>
	)
}
