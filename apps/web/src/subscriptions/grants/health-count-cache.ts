import type { GrantParkingHealth } from "./store";
export type CountSnapshot =
  | { kind: "available"; count: GrantParkingHealth }
  | { kind: "unavailable" };
type CacheState =
  | { phase: "empty" }
  | { phase: "loading"; key: string; pending: Promise<CountSnapshot> }
  | { phase: "fresh"; key: string; until: number; count: GrantParkingHealth }
  | { phase: "unavailable"; key: string; until: number };
const systemTime = () => Date.now();

/** empty -> loading -> fresh/unavailable -> expired -> loading.
 * One in-flight query, including under public health traffic. Cache failures
 * briefly too, so an unavailable database cannot be hammered by probes. */
export class GrantHealthCountCache {
  private state: CacheState = { phase: "empty" };
  constructor(private readonly clock: () => number = systemTime) {}

  read(key: string, load: () => Promise<GrantParkingHealth>): Promise<CountSnapshot> {
    const current = this.state;
    if (current.phase !== "empty" && current.key === key) {
      if (current.phase === "loading") return current.pending;
      if (this.clock() < current.until)
        return Promise.resolve(
          current.phase === "fresh"
            ? { kind: "available", count: current.count }
            : { kind: "unavailable" },
        );
    }
    const pending: Promise<CountSnapshot> = Promise.resolve()
      .then(load)
      .then((count) => {
        if (
          ![count.unresolved, count.configMissingKey].every(
            (value) => Number.isSafeInteger(value) && value >= 0,
          ) ||
          count.configMissingKey > count.unresolved
        )
          throw new Error("Invalid health count");
        return this.settle(key, pending, { kind: "available", count });
      })
      .catch(() => this.settle(key, pending, { kind: "unavailable" }));
    this.state = { phase: "loading", key, pending };
    return pending;
  }

  private settle(
    key: string,
    pending: Promise<CountSnapshot>,
    value: CountSnapshot,
  ): CountSnapshot {
    if (this.state.phase === "loading" && this.state.pending === pending)
      this.state =
        value.kind === "available"
          ? { phase: "fresh", key, until: this.clock() + 60_000, count: value.count }
          : { phase: "unavailable", key, until: this.clock() + 5_000 };
    return value;
  }
}
