/**
 * One step after the other. One that fails doesn't keep the others from their turn,
 * and the first failure is thrown at the end. With `Promise.all` that would go out at
 * once, and what still runs then can be cut off with the answer.
 */
export async function eachInTurn(steps: (() => Promise<unknown>)[]) {
	const failures: { error: unknown }[] = []
	for (const step of steps) {
		try {
			await step()
		} catch (error) {
			failures.push({ error })
		}
	}
	const [first] = failures
	if (first) throw first.error
}
