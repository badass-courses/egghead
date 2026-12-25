import type { CreateProblem } from './submit-create'

/**
 * A create can fail after the post is saved, so never just say "try again":
 * that is how second drafts get made. `created` says what to do when the post
 * exists and only the step after it failed.
 */
export function CreateFailed({
	problem,
	created,
}: {
	problem: CreateProblem
	created?: string
}) {
	const postList = (
		<a className="underline" href="/posts" target="_blank">
			the post list
		</a>
	)
	return (
		<p
			role="alert"
			className="bg-destructive text-destructive-foreground rounded-md p-3 text-sm"
		>
			{problem === 'hand-over' ? (
				<>
					Your post was created, so don&apos;t create it again. It&apos;s in{' '}
					{postList}. {created}
				</>
			) : (
				<>
					Something went wrong. Your post may still have been created, so check{' '}
					{postList} before you try again. If it isn&apos;t there, sign out,
					sign in and retry.
				</>
			)}
		</p>
	)
}
