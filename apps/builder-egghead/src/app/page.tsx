import { StaffSupportLink } from '@/components/staff-support-link'
import { SignOut } from './_components/sign-out'

export default function BuilderHome() {
	return (
		<main className="mx-auto flex w-full max-w-xl flex-1 flex-col items-start justify-center gap-6 px-6 py-16">
			<h1 className="text-3xl font-bold tracking-tight">Publishing on egghead</h1>
			<p className="leading-7">
				To publish a lesson or course, contact <StaffSupportLink />.
			</p>
			<a
				className="font-medium underline underline-offset-4"
				href="https://github.com/badass-courses/egghead/blob/main/apps/builder-egghead/docs/content-mcp.md"
			>
				Read the command line publishing guide
			</a>
			<SignOut />
		</main>
	)
}
