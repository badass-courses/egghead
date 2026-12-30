import { StaffSupportLink } from '@/components/staff-support-link'
import { staffLoginMode } from '@/server/staff-sign-in'

import { EmailNotice } from './email-notice'

export const dynamic = 'force-dynamic'

export default function CheckYourEmailTemplate() {
	return (
		<main data-check-your-email="">
			<div data-container="">
				<h1 data-title="">Check your email</h1>
				{staffLoginMode() === 'native' ? (
					<>
						<p className="text-balance">
							If this email address has access to the builder, a sign-in link
							is on its way. It works once and expires in 15 minutes.
						</p>
						<p className="text-balance">
							Still waiting after a few minutes? Check your spam folder or
							email <StaffSupportLink />.
						</p>
					</>
				) : (
					<EmailNotice />
				)}
			</div>
		</main>
	)
}
