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
/** The linkable Rails user's address after an email change on Rails. */
export const CHANGED_EMAIL = "dormant.moved@example.test";

export function exportLines(options: { emailChanged?: boolean; linkableLive?: boolean } = {}) {
  return [
    // After the change, Rails exports only the new address, now with a live sub.
    options.emailChanged
      ? { railsUserId: RAILS_IDS.linkable, email: CHANGED_EMAIL, hasLiveRailsSubscription: true }
      : {
          railsUserId: RAILS_IDS.linkable,
          email: "  dormant.rails@example.TEST ",
          // Same address, newly subscribed: the row an older load must not revert.
          hasLiveRailsSubscription: options.linkableLive ?? false,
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

/**
 * Sets (or, for undefined, removes) process.env entries for one awaited call,
 * then restores them. The router reads the flag only from process.env, so this
 * is the only way a test turns it on. node:test runs a file's top-level tests
 * one at a time, so no other test sees the change.
 */
function setEnv(values: Readonly<Record<string, string | undefined>>) {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

export async function withEnv<T>(
  vars: Readonly<Record<string, string | undefined>>,
  work: () => Promise<T>,
): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  setEnv(vars);
  try {
    return await work();
  } finally {
    setEnv(saved);
  }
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
    CHANGED_EMAIL,
    LEGACY_KEY,
    SUPPRESSION_KEY,
    ...hmacs,
  ];
}
