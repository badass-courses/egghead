// Synthetic fixtures only: reserved .test addresses and throwaway keys.
import { spawnSync } from "node:child_process";

export const LEGACY_KEY = "a1".repeat(32);
export const SUPPRESSION_KEY = "synthetic-suppression-key-not-a-real-secret";

export const PEOPLE = {
  fresh: "fresh.buyer@example.test",
  linkable: "Dormant.Rails@Example.test",
  ambiguous: "twice@example.test",
  live: "live.sub@example.test",
  suppressed: "erased.person@example.test",
  existing: "already.cb@example.test",
  relinked: "renamed.elsewhere@example.test",
  imported: "imported.member@example.test",
} as const;

export const RAILS_IDS = {
  linkable: 7001,
  ambiguousA: 7002,
  ambiguousB: 7003,
  live: 7004,
  relinked: 7005,
  imported: 7008,
} as const;

/** One JSON line per Rails user, as Lockjaw's export will produce. The
 * ambiguous address differs only by case and surrounding whitespace, which the
 * suppression normaliser folds into one identity.
 */
export function exportLines() {
  return [
    {
      railsUserId: RAILS_IDS.linkable,
      email: "  dormant.rails@example.TEST ",
      hasLiveRailsSubscription: false,
    },
    { railsUserId: RAILS_IDS.ambiguousA, email: PEOPLE.ambiguous, hasLiveRailsSubscription: false },
    {
      railsUserId: String(RAILS_IDS.ambiguousB),
      email: "TWICE@example.test\t",
      hasLiveRailsSubscription: false,
    },
    { railsUserId: RAILS_IDS.live, email: PEOPLE.live, hasLiveRailsSubscription: true },
    // Duplicate export line for the same pair: folds into one live row.
    { railsUserId: RAILS_IDS.live, email: PEOPLE.live, hasLiveRailsSubscription: false },
    { railsUserId: RAILS_IDS.relinked, email: PEOPLE.relinked, hasLiveRailsSubscription: false },
    { railsUserId: RAILS_IDS.imported, email: PEOPLE.imported, hasLiveRailsSubscription: false },
    { railsUserId: 7006, email: null, hasLiveRailsSubscription: false },
    { railsUserId: 7007, email: "   ", hasLiveRailsSubscription: false },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n")
    .concat("\n");
}

export const EXPECTED_COUNTS = {
  rows: 9,
  skippedEmptyEmail: 2,
  indexRows: 6,
  distinctHmacs: 5,
  ambiguousHmacs: 1,
  liveSubscriptionRows: 1,
};

export function runLoader(args: readonly string[], env: Record<string, string | undefined>) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/legacy-identity-index.ts", ...args],
    {
      // Only the variables named here: no ambient key or database URL leaks in.
      env: {
        NODE_ENV: "test",
        PATH: process.env["PATH"],
        TMPDIR: process.env["TMPDIR"],
        TSX_TSCONFIG_PATH: "apps/web/tsconfig.json",
        ...env,
      },
      encoding: "utf8",
    },
  );
}

/** Every string that must never reach a log line. */
export function forbiddenLogText(hmacs: readonly string[]) {
  return [
    ...Object.values(PEOPLE),
    ...Object.values(PEOPLE).map((email) => email.toLowerCase()),
    "dormant.rails",
    "twice@",
    LEGACY_KEY,
    SUPPRESSION_KEY,
    ...hmacs,
  ];
}
