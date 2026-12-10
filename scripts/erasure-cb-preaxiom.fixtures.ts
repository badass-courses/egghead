import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  buildPlan,
  type Snapshot,
  type Column,
  type RailsFacts,
  type StripeEvidence,
} from "./erasure-cb-model";

const key = "synthetic-pre-axiom-key";
export async function fixture() {
  const hmac = await suppressionHmac("preaxiom@example.invalid", key);
  const snapshot: Snapshot = {
    egghead_User: [
      {
        id: "synthetic",
        email: "preaxiom@example.invalid",
        name: null,
        emailVerified: null,
        createdAt: "2020-01-01T00:00:00Z",
        legacyRailsUserId: "17",
        fields: JSON.stringify({ legacyRailsUserId: "17" }),
      },
    ],
    egghead_ErasureSuppression: [{ hmac, liftedAt: null }],
  };
  const facts: RailsFacts = {
    erasureAt: null,
    userCreatedAt: null,
    lastSignInAt: null,
    customerIds: [],
    subscriptions: [],
    purchases: [],
    coverage: "complete",
    preAxiomReadComplete: true,
    preAxiomUnresolvedBindings: 0,
    preAxiomLiveSubscriptions: 0,
    resolvedRailsUserId: "17",
    preAxiomBindings: [
      {
        railsUserId: "17",
        optOutSource: "login",
        scrambled: true,
        namesClear: true,
        canContact: false,
        otherLiveUsers: 0,
      },
    ],
  };
  const stripe: StripeEvidence = new Map([
    ["synthetic", { live: 0, latest: 0, complete: true, openDisputes: 0 }],
  ]);
  return { hmac, snapshot, facts, stripe };
}
export async function planFixture(
  input: Awaited<ReturnType<typeof fixture>>,
  suppressionKey = key,
) {
  const columns: Column[] = Object.entries(input.snapshot).flatMap(([table, rows]) =>
    [...new Set(rows.flatMap((row) => Object.keys(row)))].map((column) => ({
      table,
      column,
      dataType: column === "fields" ? "json" : "varchar",
      primary:
        column ===
        (table === "egghead_ResourceProgress"
          ? "resourceId"
          : table === "egghead_ErasureSuppression"
            ? "hmac"
            : "id"),
    })),
  );
  return buildPlan({
    snapshot: input.snapshot,
    columns,
    key: suppressionKey,
    asOf: Date.parse("2026-12-10T18:00:00Z"),
    stripe: input.stripe,
    rails: new Map([[input.hmac, input.facts]]),
  });
}
