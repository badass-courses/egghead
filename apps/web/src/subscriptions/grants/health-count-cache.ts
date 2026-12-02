import type { GrantParkingHealth } from "./store";
import { GrantSchemaMissing } from "./schema";
export type CountSnapshot =
  | { kind: "available"; count: GrantParkingHealth }
  | { kind: "unavailable"; reason: "grant_schema_missing" | "grant_store_unavailable" };
type CacheState =
  | { phase: "empty" }
  | { phase: "loading"; key: string; pending: Promise<CountSnapshot> }
  | { phase: "fresh"; key: string; until: number; count: GrantParkingHealth }
  | {
      phase: "unavailable";
      key: string;
      until: number;
      reason: "grant_schema_missing" | "grant_store_unavailable";
    };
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
            : { kind: "unavailable", reason: current.reason },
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
      .catch((error) =>
        this.settle(key, pending, {
          kind: "unavailable",
          reason:
            error instanceof GrantSchemaMissing
              ? "grant_schema_missing"
              : "grant_store_unavailable",
        }),
      );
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
          : { phase: "unavailable", key, until: this.clock() + 5_000, reason: value.reason };
    return value;
  }
}
