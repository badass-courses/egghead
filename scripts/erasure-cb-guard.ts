import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { refuse } from "./erasure-cb-evidence";
export const SENTINEL_GUARD_FILES = {
  module: "apps/web/src/subscriptions/erasure-sentinel.ts",
  migration: "apps/web/src/subscriptions/grants/migrations/0002-parked-resolution.sql",
  consumers: [
    "apps/web/src/subscriptions/checkout-customer.ts",
    "apps/web/src/subscriptions/checkout.ts",
    "apps/web/src/workshops/checkout.ts",
    "apps/web/src/subscriptions/grants/handler.ts",
    "apps/web/src/subscriptions/grants/mysql-store.ts",
  ],
};
export async function verifySentinelGuard(sha: string | undefined, cwd = process.cwd()) {
  if (!sha || !/^[a-f0-9]{40}$/.test(sha)) refuse("SENTINEL_GUARD_SHA_REQUIRED");
  const git = async (args: string[]) =>
    (await promisify(execFile)("git", args, { cwd, timeout: 30000, maxBuffer: 2 * 1024 * 1024 }))
      .stdout;
  try {
    await git(["fetch", "origin", "main"]);
    if ((await git(["rev-parse", "--verify", `${sha}^{commit}`])).trim() !== sha)
      refuse("SENTINEL_GUARD_SHA_UNRESOLVED");
    await git(["merge-base", "--is-ancestor", sha, "origin/main"]);
    for (const file of [SENTINEL_GUARD_FILES.module, SENTINEL_GUARD_FILES.migration])
      if (!(await git(["show", `${sha}:${file}`])).trim()) refuse("SENTINEL_GUARD_FILES_MISSING");
    const consumerContents = await Promise.all(
      SENTINEL_GUARD_FILES.consumers.map((file) => git(["show", `${sha}:${file}`])),
    );
    if (
      consumerContents.some(
        (content) =>
          !/^\s*import[\s\S]*?from\s*['"][^'"\n]*(?:\/erasure-sentinel|@egghead\/core\/erasure-sentinel)['"]/m.test(
            content,
          ),
      )
    )
      refuse("SENTINEL_GUARD_IMPORT_MISSING");
    return sha;
  } catch {
    return refuse("SENTINEL_GUARD_NOT_ON_MAIN_OR_INCOMPLETE");
  }
}
