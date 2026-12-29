// Operator commands around the kept file (docs/runbooks/erasure-kept-file.md):
//
//   --build         one export of Rails' database and the last evidence of the open
//                   deletions become the kept file. Once, right after Rails closed.
//   --evidence      the Rails evidence the erasure pass asks for, for exactly its
//                   candidates. It replaces the export task that ran in Rails.
//   --drop-deleted  the file again, without the people who were deleted since.
//
// Each one reads the deletion marks in the database, and writes nothing there.
import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  LEGACY_IDENTITY_KEY_ENV,
  legacyRailsIdMarker,
} from "../apps/web/src/signup/legacy-identity-hmac";
import { paidPrivatePath } from "./access-bridge-private";
import { errorCode, railsEvidenceSchema, refuse } from "./erasure-cb-evidence";
import {
  assertKept,
  buildKeptFile,
  keptFacts,
  keptRailsIds,
  openKeptFile,
  readKeptExport,
  sealKeptFile,
  withoutPeople,
  type KeptFile,
} from "./erasure-cb-kept-file-model";
import { LEGACY_INDEX_MARKER_TABLE } from "./erasure-cb-legacy-index";
import { legacyIndexAccess } from "./erasure-cb-legacy-index-db";
import { openPlan, sealPlan } from "./erasure-cb-pass";
import { sequence } from "./erasure-cb-sequence";
import { connect, inventory, queryRows } from "./erasure-cb-store";

const HELP = `Usage:
  pnpm erasure:kept-file --build --export <file> --export-sha <sha256> \\
    --deletions <sealed Rails evidence> --deletions-sha <sha256> \\
    --closed-at <time> --keep-until <time> --approval <text> --out <file>
  pnpm erasure:kept-file --evidence --kept <file> --kept-sha <sha256> \\
    --candidates <file> --out <file>
  pnpm erasure:kept-file --drop-deleted --kept <file> --kept-sha <sha256> --out <file>`;

const shaOf = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const given = (value: string | undefined) => value || refuse("INPUT_INVALID");

/** A file only the operator can read, by the fingerprint they were given. */
export async function readPinned(path: string | undefined, expected: string | undefined) {
  const at = await paidPrivatePath(given(path)).catch(() => refuse("PRIVATE_FILE_REQUIRED"));
  if (((await stat(at)).mode & 0o077) !== 0) refuse("PRIVATE_FILE_REQUIRED");
  const bytes = await readFile(at);
  if (shaOf(bytes) !== given(expected)) refuse("FILE_SHA_MISMATCH");
  return bytes;
}
async function writeNew(path: string | undefined, bytes: string | Buffer) {
  const at = await paidPrivatePath(given(path)).catch(() => refuse("PRIVATE_FILE_REQUIRED"));
  await writeFile(at, bytes, { flag: "wx", mode: 0o600 });
  return shaOf(bytes);
}

/** Of everybody in the file, the ones with a deletion mark. */
async function readDeleted(
  file: KeptFile,
  env: NodeJS.ProcessEnv,
  key: string,
  open: typeof connect,
): Promise<ReadonlySet<string>> {
  const db = await open(given(env["ERASURE_CB_DATABASE_URL"]), "read-only");
  try {
    // Refuses a wrong or missing key: under it, nobody would look deleted.
    const access = await legacyIndexAccess(db, await inventory(db), env, key);
    if (access.kind !== "keyed") return refuse("LEGACY_INDEX_ABSENT");
    const rows = await queryRows(
      db,
      `SELECT railsIdHmac FROM ${LEGACY_INDEX_MARKER_TABLE} WHERE keyFingerprint = ?`,
      [access.fingerprint],
    );
    const marks = new Set(rows.map((row) => row["railsIdHmac"]));
    const ids = keptRailsIds(file);
    const deleted = new Set<string>();
    const batches = Array.from({ length: Math.ceil(ids.length / 5000) }, (_, index) =>
      ids.slice(index * 5000, (index + 1) * 5000),
    );
    await sequence(batches, async (batch) => {
      const markers = await Promise.all(batch.map((id) => legacyRailsIdMarker(id, access.key)));
      for (const [index, id] of batch.entries())
        if (marks.has(markers[index] ?? "")) deleted.add(id);
    });
    return deleted;
  } finally {
    await db.end();
  }
}

const candidateSchema = z.strictObject({
  version: z.literal(2),
  hmacs: z.array(z.string().regex(/^[a-f0-9]{64}$/)),
});

export async function runKeptFile(
  argv: string[],
  env: NodeJS.ProcessEnv,
  deps: { readonly connect?: typeof connect; readonly now?: () => number } = {},
) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      build: { type: "boolean", default: false },
      evidence: { type: "boolean", default: false },
      "drop-deleted": { type: "boolean", default: false },
      export: { type: "string" },
      "export-sha": { type: "string" },
      deletions: { type: "string" },
      "deletions-sha": { type: "string" },
      "closed-at": { type: "string" },
      "keep-until": { type: "string" },
      approval: { type: "string" },
      kept: { type: "string" },
      "kept-sha": { type: "string" },
      candidates: { type: "string" },
      out: { type: "string" },
    },
  });
  if ([values.build, values.evidence, values["drop-deleted"]].filter(Boolean).length !== 1)
    refuse("INPUT_INVALID");
  const key = given(env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
  given(env[LEGACY_IDENTITY_KEY_ENV]);
  const open = deps.connect ?? connect;
  const now = (deps.now ?? Date.now)();

  if (values.build) {
    const exported = await readKeptExport(
      await readPinned(values.export, values["export-sha"]),
      key,
    );
    const sealed = await readPinned(values.deletions, values["deletions-sha"]);
    const built = buildKeptFile({
      takenAt: exported.takenAt,
      people: exported.people,
      evidence: railsEvidenceSchema.parse(openPlan(sealed.toString(), key, "rails-evidence")),
      closedAt: z.iso.datetime().parse(values["closed-at"]),
      keepUntil: z.iso.datetime().parse(values["keep-until"]),
      approval: given(values.approval),
    });
    assertKept(built, now);
    // Rails still had everybody we deleted here ourselves.
    const file = withoutPeople(built, await readDeleted(built, env, key, open));
    const { people, scrambled, withoutAddress, users } = exported.counts;
    return {
      event: "kept_file_built",
      keptSha256: await writeNew(values.out, sealKeptFile(file, key)),
      users,
      people,
      scrambled,
      withoutAddress,
      kept: file.people.length,
      openDeletions: file.deletions.length,
      droppedAsDeleted:
        built.people.length + built.deletions.length - file.people.length - file.deletions.length,
      keepUntil: file.header.keepUntil,
    };
  }

  const bytes = await readPinned(values.kept, values["kept-sha"]);
  const file = openKeptFile(bytes, key);
  assertKept(file, now);
  const deleted = await readDeleted(file, env, key, open);
  if (values["drop-deleted"]) {
    const left = withoutPeople(file, deleted);
    return {
      event: "kept_file_dropped",
      before: shaOf(bytes),
      keptSha256: await writeNew(values.out, sealKeptFile(left, key)),
      dropped:
        file.people.length + file.deletions.length - left.people.length - left.deletions.length,
      kept: left.people.length,
    };
  }
  // Somebody deleted can't stand in it as if they were still there.
  if (deleted.size) refuse("KEPT_FILE_HAS_DELETED_PEOPLE");
  const candidateBytes = await readFile(given(values.candidates));
  const { hmacs } = candidateSchema.parse(JSON.parse(candidateBytes.toString()));
  const facts = keptFacts(file, hmacs, now);
  const evidence = railsEvidenceSchema.parse({
    version: 2,
    capturedAt: new Date(now).toISOString(),
    candidateSha256: shaOf(candidateBytes),
    erasureDateAuthority: file.header.approval,
    // The pass refuses an apply with another file than its dry run had.
    erasureAuthoritySha256: shaOf(bytes),
    facts,
  });
  return {
    event: "kept_file_evidence",
    railsSha256: await writeNew(values.out, sealPlan(evidence, key, "rails-evidence")),
    candidates: hmacs.length,
    known: facts.filter((row) => (row.evidence.railsUserCount ?? 0) > 0).length,
    keptSha256: shaOf(bytes),
  };
}

/** Run it and print the outcome. Returns the exit code. */
export async function printKeptFile(...input: Parameters<typeof runKeptFile>): Promise<0 | 1> {
  try {
    console.log(JSON.stringify(await runKeptFile(...input)));
    return 0;
  } catch (error) {
    // Codes only: never a line of a file, SQL or a credential.
    const code = errorCode(error);
    console.error(JSON.stringify({ event: "kept_file_refused", code }));
    if (code === "INPUT_INVALID") console.error(HELP);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await printKeptFile(process.argv.slice(2), process.env);
