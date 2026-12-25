/**
 * A create can fail after the post is saved, so never just say "try again":
 * that is how second drafts get made.
 */
export function CreateFailed() {
	return (
		<p
			role="alert"
			className="bg-destructive text-destructive-foreground rounded-md p-3 text-sm"
		>
			Something went wrong. Your post may still have been created, so check{' '}
			<a className="underline" href="/posts" target="_blank">
				the post list
			</a>{' '}
			before you try again. If it isn&apos;t there, sign out, sign in and retry.
		</p>
	)
}
