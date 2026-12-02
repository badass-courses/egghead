/** A transaction must stop at its first failure, not enqueue later writes. */
export async function sequence<T>(
  values: readonly T[],
  run: (value: T) => Promise<void>,
): Promise<void> {
  await values.reduce((previous, value) => previous.then(() => run(value)), Promise.resolve());
}
