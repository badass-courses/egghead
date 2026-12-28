import { notFound, redirect } from 'next/navigation'
import { Layout } from '@/components/app/layout'
import { db } from '@/db'
import { getServerAuthSession } from '@/server/auth'

import EditAccountForm from '../../_components/edit-account-form'
import { accountFormUser } from '../../_components/form-user'

type Props = {
	params: Promise<{ id: string }>
}

export default async function ProfilePage(props: Props) {
	const { session, ability } = await getServerAuthSession()
	const params = await props.params

	if (!ability.can('manage', 'all') && session.user?.id !== params.id) {
		redirect('/')
	}

	const account = await db.query.users.findFirst({
		columns: { id: true, name: true, email: true, fields: true },
		where: (users, { eq }) => eq(users.id, params.id),
	})
	if (!account) notFound()

	return (
		<Layout>
			<main className="max-w-(--breakpoint-sm) mx-auto w-full">
				<EditAccountForm user={accountFormUser(account)} />
			</main>
		</Layout>
	)
}
