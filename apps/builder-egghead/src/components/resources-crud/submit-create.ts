/**
 * How far a create got when it failed. `create`: it may or may not exist.
 * `hand-over`: it exists, but the step after it failed.
 */
export type CreateProblem = 'create' | 'hand-over'

/**
 * Creates a resource and hands it on. The form is cleared only once the
 * resource exists: a failed create keeps what the author entered, and a failed
 * hand-over can't be retried into a second draft.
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
	let problem: CreateProblem = 'create'
	try {
		const resource = await create()
		if (!resource) return problem
		problem = 'hand-over'
		form.reset()
		await handOver(resource)
		return null
	} catch (error) {
		console.error(`Creating a resource failed at ${problem}`, error)
		return problem
	}
}
