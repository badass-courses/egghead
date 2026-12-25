/**
 * How far a create got when it failed. `create`: it may or may not exist.
 * `hand-over`: it exists, but the step after it failed.
 */
export type CreateProblem = 'create' | 'hand-over'

/**
 * Creates a resource and hands it on. The form is cleared only if the resource
 * exists: a failed create keeps what the author entered, and a failed hand-over
 * can't be retried into a second draft.
 */
export async function submitCreate<T>({
	form,
	create,
	handOver,
}: {
	form: { reset: () => void }
	create: () => Promise<T | null>
	handOver: (resource: T) => Promise<void>
}): Promise<CreateProblem | null> {
	let resource: T | null = null
	try {
		resource = await create()
		if (!resource) return 'create'
		await handOver(resource)
		return null
	} catch (error) {
		const problem = resource ? 'hand-over' : 'create'
		console.error(`Creating a resource failed at ${problem}`, error)
		return problem
	} finally {
		// Not before the hand-over: a reset also ends the form's submitting state,
		// which would turn the create button back on.
		if (resource) form.reset()
	}
}
