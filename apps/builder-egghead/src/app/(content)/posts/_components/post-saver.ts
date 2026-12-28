import type { Post, PostAccess, PostAction } from '@/lib/posts'
import type { UseFormReturn } from 'react-hook-form'

type State = Post['fields']['state']

/**
 * Saves the post editor's form, one save at a time. The form has already
 * switched to the state an action asks for, so a save that fails puts back the
 * state the server last returned.
 *
 * The access is only sent as a choice if the author changed it on this page.
 * Otherwise an old page would undo what someone else has chosen since.
 */
export function postSaver({
	form,
	toast,
	send,
}: {
	form: Pick<UseFormReturn<Post>, 'getValues' | 'setValue'>
	toast: (message: {
		title: string
		description: string
		variant: 'destructive'
	}) => void
	send: (
		values: Post,
		action?: PostAction,
		chosenAccess?: PostAccess,
	) => Promise<{ post: Post } | { refused: string }>
}) {
	let stored: State = form.getValues('fields.state')
	let shownAccess = form.getValues('fields.access')
	let running: Promise<unknown> | null = null

	const stop = (title: string, description: string): never => {
		toast({ title, description, variant: 'destructive' })
		form.setValue('fields.state', stored)
		throw new Error(description)
	}

	const run = async (values: Post, action?: PostAction) => {
		const { access } = values.fields
		const saved = await send(
			values,
			action,
			access === shownAccess ? undefined : access,
		).catch(() => null)
		// It may have been saved. Another Save from here would send the old state,
		// which could take a post that did publish back to draft.
		if (!saved)
			return stop(
				'The save may not have finished',
				"Open this post in another tab and check its text and status before you save here again. If it did save, copy anything you've typed since, then reload this page.",
			)
		if ('refused' in saved)
			return stop(
				'The save did not finish',
				`${saved.refused} Keep this page open so you don't lose your changes.`,
			)
		stored = saved.post.fields.state
		shownAccess = saved.post.fields.access
		// Not over a choice the author made while this was being saved.
		if (form.getValues('fields.access') === access)
			form.setValue('fields.access', shownAccess)
		return saved.post
	}

	return async (values: Post, action?: PostAction) => {
		// The action bar unlocks as soon as the form's state changes, which is
		// before a publish has finished.
		if (running) {
			toast({
				title: 'Still saving',
				description: 'Wait for the last save to finish, then try again.',
				variant: 'destructive',
			})
			await running
			form.setValue('fields.state', stored)
			throw new Error('Another save was still running')
		}
		const saving = run(values, action)
		running = saving.catch(() => null)
		try {
			return await saving
		} finally {
			running = null
		}
	}
}
