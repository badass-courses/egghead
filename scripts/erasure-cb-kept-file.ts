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
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { isRailsScrubbedEmailOf } from "../apps/web/src/access/blocked-people";
import {
  LEGACY_IDENTITY_KEY_ENV,
  legacyRailsIdMarker,
} from "../apps/web/src/signup/legacy-identity-hmac";
import { paidPrivatePath } from "./access-bridge-private";
import { errorCode, railsEvidenceSchema, refuse } from "./erasure-cb-evidence";
import {
  assertKept,
  buildKeptFile,
  contactOnly,
  deletedId,
  keptFacts,
  keptRailsIds,
  openKeptFile,
  readKeptExport,
  sealKeptFile,
  withoutPeople,
} from "./erasure-cb-kept-file-model";
import { LEGACY_INDEX_MARKER_TABLE } from "./erasure-cb-legacy-index";
import { legacyIndexAccess } from "./erasure-cb-legacy-index-db";
import { openPlan, sealPlan } from "./erasure-cb-pass";
import { sequence } from "./erasure-cb-sequence";
import { connect, inventory, queryRows, type Db } from "./erasure-cb-store";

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
async function writeNew(path: string | undefined, bytes: string | Buffer, flag = "wx") {
  const at = await paidPrivatePath(given(path)).catch(() => refuse("PRIVATE_FILE_REQUIRED"));
  await writeFile(at, bytes, { flag, mode: 0o600 });
  return shaOf(bytes);
}
const batchesOf = (ids: readonly string[], size: number) =>
  Array.from({ length: Math.ceil(ids.length / size) }, (_, index) =>
    ids.slice(index * size, (index + 1) * size),
  );

/** Of these Rails ids, the ones with a deletion mark. */
async function readDeleted(
  db: Db,
  ids: readonly string[],
  env: NodeJS.ProcessEnv,
  key: string,
): Promise<ReadonlySet<string>> {
  // Refuses a wrong or missing key: under it, nobody would look deleted.
  const access = await legacyIndexAccess(db, await inventory(db), env, key);
  if (access.kind !== "keyed") return refuse("LEGACY_INDEX_ABSENT");
  const rows = await queryRows(
    db,
    `SELECT railsIdHmac FROM ${LEGACY_INDEX_MARKER_TABLE} WHERE keyFingerprint = ?`,
    [access.fingerprint],
  );
  const marks = new Set(rows.map((row) => row["railsIdHmac"]));
  const deleted = new Set<string>();
  await sequence(batchesOf(ids, 5000), async (batch) => {
    const markers = await Promise.all(batch.map((id) => legacyRailsIdMarker(id, access.key)));
    for (const [index, id] of batch.entries()) if (marks.has(markers[index] ?? "")) deleted.add(id);
  });
  return deleted;
}

const accountRows = z.array(
  z.object({ id: z.string(), email: z.string(), railsUserId: z.string() }),
);
/** The address Rails left behind for this very account when it deleted it. */
const isScrambledFor = (email: string, railsUserId: string) =>
  isRailsScrubbedEmail(email) &&
  normalizeSuppressionEmail(email).startsWith(`user_${railsUserId}_`);
/**
 * The accounts here whose Rails account Rails deleted. `cameBack`: their address was
 * blocked, and they took the block off themselves by signing in. They stay.
 * `scrambled`: they came here after that deletion, with the address it left behind.
 */
async function readAccountsOf(db: Db, railsUserIds: readonly string[], key: string) {
  const found: {
    id: string;
    railsUserId: string;
    hmac: string;
    scrambled: boolean;
    cameBack: boolean;
  }[] = [];
  await sequence(batchesOf(railsUserIds, 1000), async (batch) => {
    const rows = accountRows.parse(
      await queryRows(
        db,
        `SELECT id, email, CAST(legacyRailsUserId AS CHAR) AS railsUserId FROM egghead_User WHERE legacyRailsUserId IN (${batch.map(() => "?").join(", ")})`,
        [...batch],
      ),
    );
    if (!rows.length) return;
    const accounts = await Promise.all(
      rows.map(async ({ id, email, railsUserId }) => ({
        id,
        railsUserId,
        hmac: await suppressionHmac(email, key),
        scrambled: isRailsScrubbedEmailOf(email, railsUserId),
      })),
    );
    const lifted = new Set(
      (
        await queryRows(
          db,
          `SELECT hmac FROM egghead_ErasureSuppression WHERE liftedAt IS NOT NULL AND hmac IN (${accounts.map(() => "?").join(", ")})`,
          accounts.map((account) => account.hmac),
        )
      ).map((row) => row["hmac"]),
    );
    found.push(
      ...accounts.map((account) => Object.assign(account, { cameBack: lifted.has(account.hmac) })),
    );
  });
  return found;
}

/** The accounts here that name a Rails account the export doesn't have. */
async function readUnknownTo(db: Db, known: ReadonlySet<string>) {
  const size = 5000;
  const unknown: { id: string; railsUserId: string }[] = [];
  const after = async (cursor: string): Promise<void> => {
    const rows = z
      .array(z.object({ id: z.string(), railsUserId: z.string() }))
      .parse(
        await queryRows(
          db,
          `SELECT id, CAST(legacyRailsUserId AS CHAR) AS railsUserId FROM egghead_User WHERE legacyRailsUserId > ? ORDER BY legacyRailsUserId LIMIT ${size}`,
          [cursor],
        ),
      );
    unknown.push(...rows.filter((row) => !known.has(row.railsUserId)));
    const last = rows.at(-1);
    if (last && rows.length === size) await after(last.railsUserId);
  };
  await after("");
  return unknown;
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
  const now = (deps.now ?? Date.now)();
  const reading = async <T>(read: (db: Db) => Promise<T>) => {
    const db = await (deps.connect ?? connect)(given(env["ERASURE_CB_DATABASE_URL"]), "read-only");
    try {
      return await read(db);
    } finally {
      await db.end();
    }
  };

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
    const known = new Set([...exported.people.map((person) => person.id), ...exported.deleted]);
    const { deleted, accounts, unknown } = await reading(async (db) => ({
      deleted: await readDeleted(db, [...keptRailsIds(built), ...exported.deleted], env, key),
      accounts: await readAccountsOf(db, exported.deleted, key),
      unknown: await readUnknownTo(db, known),
    }));
    /**
     * For a person to look at while Rails can still be asked. A new try replaces the list
     * of an earlier one, and takes it away if there is nobody to name.
     */
    const list = async (name: string, rows: readonly { id: string; railsUserId: string }[]) => {
      const at = `${given(values.out)}.${name}.json`;
      if (!rows.length) {
        await rm(at, { force: true });
        return;
      }
      const named = rows.map(({ id, railsUserId }) => ({ userId: id, railsUserId }));
      await writeNew(at, `${JSON.stringify({ version: 1, accounts: named })}\n`, "w");
    };
    const cameBack = accounts.filter((account) => account.cameBack);
    await list("came-back", cameBack);
    await list("unknown-to-rails", unknown);
    // Their address here says itself that Rails deleted them, so they can still be found
    // once Rails is off. They have to be cleared here all the same.
    const scrambledHere = accounts.filter((account) => account.scrambled);
    await list("scrambled-here", scrambledHere);
    // Rails deleted them, we didn't, and the last evidence doesn't have them. Once Rails is
    // off, nobody could find them any more.
    const openIds = new Set(built.deletions.map(deletedId));
    // The address alone stands for somebody only where the evidence can't say whose it is.
    const openHashes = new Set(
      built.deletions.filter((row) => deletedId(row) === null).map((row) => row.hmac),
    );
    const missing = accounts.filter(
      ({ railsUserId, hmac, cameBack: back, scrambled: already }) =>
        !back &&
        !already &&
        !openIds.has(railsUserId) &&
        !openHashes.has(hmac) &&
        !deleted.has(railsUserId),
    );
    await list("missing-deletions", missing);
    if (missing.length) refuse(`KEPT_DELETIONS_MISSING:${missing.length}`);
    // Rails still had everybody we deleted here ourselves.
    const file = withoutPeople(built, deleted);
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
      openDeletionsWithoutId: file.deletions.filter((row) => deletedId(row) === null).length,
      deletedInRailsAndBack: cameBack.length,
      unknownToRails: unknown.length,
      scrambledHere: scrambledHere.length,
      droppedAsDeleted:
        built.people.length + built.deletions.length - file.people.length - file.deletions.length,
      keepUntil: file.header.keepUntil,
    };
  }

  const bytes = await readPinned(values.kept, values["kept-sha"]);
  const file = openKeptFile(bytes, key);
  assertKept(file, now);
  const deleted = await reading((db) => readDeleted(db, keptRailsIds(file), env, key));
  if (values["drop-deleted"]) {
    const left = withoutPeople(file, deleted);
    return {
      event: "kept_file_dropped",
      before: shaOf(bytes),
      keptSha256: await writeNew(values.out, sealKeptFile(left, key)),
      dropped:
        file.people.length + file.deletions.length - left.people.length - left.deletions.length,
      kept: left.people.length,
      destroy: "the file this read, and every copy of it: it still has them",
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
  const contacts = contactOnly(file, hmacs);
  if (contacts.length)
    await writeNew(
      `${given(values.out)}.contact-only.json`,
      `${JSON.stringify({ version: 1, hmacs: contacts })}\n`,
    );
  return {
    event: "kept_file_evidence",
    railsSha256: await writeNew(values.out, sealPlan(evidence, key, "rails-evidence")),
    candidates: hmacs.length,
    known: facts.filter((row) => (row.evidence.railsUserCount ?? 0) > 0).length,
    // Another account's contact: they may have used another address there.
    contactOnly: contacts.length,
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
