/** Database lock acquisition and event replay are deliberately ordered. A
 * Promise chain avoids concurrent locks/fresh reads or unbounded API fan-out.
 */
export async function mapInOrder<T, R>(
  values: readonly T[],
  work: (value: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  await values.reduce(
    (prior, value) =>
      prior.then(async () => {
        results.push(await work(value));
        return undefined;
      }),
    Promise.resolve(),
  );
  return results;
}
