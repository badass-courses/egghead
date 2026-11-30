// Sync Rails feed tokens (hashed) into egghead_LegacyFeedToken.
//
// Usage:
//   pnpm feeds:import-tokens <export.csv>                 # dry run: parse, match, count revocations
//   pnpm feeds:import-tokens <export.csv> --apply         # upsert, then revoke rows absent from the export
//   ... --apply --allow-mass-revoke                       # allow revoking >10% of active rows
//
// A fresh hash-only export is required. Run scripts/rails-export-feed-tokens.rb
// inside Rails with its existing suppression key in the Rails environment.
// It computes source email HMACs there; neither key nor raw email/token leaves
// Rails. Old SQL exports lack source evidence and are refused before DB access.
// See docs/runbooks/erasure-suppression.md for Lockjaw's approved export step.
//
// Writes need the runtime guard: local Docker, or EGGHEAD_RUNTIME=production
// with EGGHEAD_FEED_TOKEN_IMPORT_APPROVED=true. Beta is refused for writes
// because beta is read-only for this app. The script prints counts only; it
// never prints emails, user ids or hashes.

import { runLegacyFeedTokenImport } from "../apps/web/src/feeds/token-import-run";

async function main() {
  const [file, ...flags] = process.argv.slice(2);
  if (!file) {
    throw new Error(
      "Usage: import-legacy-feed-tokens <export.csv> [--apply] [--allow-mass-revoke]",
    );
  }
  const summary = await runLegacyFeedTokenImport({
    file,
    apply: flags.includes("--apply"),
    allowMassRevoke: flags.includes("--allow-mass-revoke"),
  });
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
