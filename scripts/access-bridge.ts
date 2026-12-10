#!/usr/bin/env node
import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { execFile } from "node:child_process";
import { z } from "zod";
import { parseRailsAccessExport } from "../apps/web/src/access/rails-access-delta";
import {
  bridgeHash,
  canonicalBridge,
  freezeBridgePlan,
  parseBridgePlan,
  pendingSchema,
  openSchema,
  canariesSchema,
  exhaustedSchema,
  type BridgeInputs,
} from "../apps/web/src/access/access-bridge-model";
import { buildBridgePlan, bridgeMismatch } from "../apps/web/src/access/access-bridge-plan";
import { applyBridgePlan } from "../apps/web/src/access/access-bridge-apply";
import {
  connectBridge,
  readBridgeSnapshot,
  bridgeMysqlStore,
} from "../apps/web/src/access/access-bridge-mysql";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../", import.meta.url));
const options = {
  command: { type: "string", default: "plan" },
  export: { type: "string" },
  plan: { type: "string" },
  hash: { type: "string" },
  held: { type: "string" },
  "would-shorten-or-end": { type: "string" },
  receipt: { type: "string" },
  exhausted: { type: "string" },
  pending: { type: "string" },
  "pending-reader": { type: "string" },
  open: { type: "string" },
  canaries: { type: "string" },
  "max-age-seconds": { type: "string", default: "7200" },
  "batch-size": { type: "string", default: "25" },
  apply: { type: "boolean", default: false },
} as const;
function required(value: string | undefined) {
  if (!value) throw new Error("bridge required input missing");
  return value;
}
async function jsonFile(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}
export async function privateBridgePath(path: string, root: string = repo) {
  if (!isAbsolute(path)) throw new Error("bridge custody path must be absolute");
  // Resolve the parent, not just lexical segments: symlinks cannot smuggle a
  // held list into the checkout or Brain. O_EXCL/O_NOFOLLOW below protects leafs.
  const parent = await realpath(dirname(path));
  const canonicalRoot = await realpath(root);
  const destination = resolve(parent, path.split("/").at(-1) ?? "");
  const inside = relative(canonicalRoot, destination);
  if (inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside))
    throw new Error("bridge custody output cannot be in repository");
  if (destination.split("/").some((part) => part === ".brain" || part === ".git"))
    throw new Error("bridge custody output cannot be Brain or Git");
  return destination;
}
export async function writeBridgePrivate(path: string, text: string) {
  const checked = await privateBridgePath(path);
  const file = await open(
    checked,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
}
async function notifyMismatch(counts: Awaited<ReturnType<typeof bridgeMismatch>>) {
  if (!counts.alarm) return;
  // Fixed recipient, fixed fields. Never serialize a plan, exception, URL or subject.
  const body = `Access bridge alarm. Paid under-grants: ${counts.paidUnderGrant}. Suppressed grants: ${counts.suppressedGrants}. Shared or stale reach: ${counts.sharedReach}. Mapped expiring with writer off: ${counts.mappedExpiringWriterOff}. Would shorten or end: ${counts.wouldShortenOrEnd}. Would become open-ended: ${counts.wouldBecomeOpenEnded}.`;
  await exec(
    "ratking",
    [
      "send",
      "--to",
      "egghead/rails-off-boss",
      "--summary",
      "Access bridge mismatch alarm",
      "--body",
      body,
    ],
    { timeout: 30_000, maxBuffer: 65_536 },
  );
}
export async function runAccessBridge(argv: string[], notify = notifyMismatch) {
  const { values } = parseArgs({ args: argv, options, strict: true });
  const command = z.enum(["plan", "apply", "readback"]).parse(values.command);
  if (values.apply && command !== "apply") throw new Error("apply flag requires apply command");
  const exported = parseRailsAccessExport(await readFile(required(values.export), "utf8"));
  const key = required(process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
  const writerEnabled =
    z.enum(["0", "1"]).parse(process.env["EGGHEAD_GRANT_WRITER_ENABLED"]) === "1";
  const maxAgeMs = z.coerce.number().int().positive().parse(values["max-age-seconds"]) * 1000;
  const canaries = canariesSchema.parse(await jsonFile(required(values.canaries)));
  const openPath = required(values.open);
  const exhaustedPath = await privateBridgePath(required(values.exhausted));
  const receiptPath = await privateBridgePath(required(values.receipt));
  const wouldPath = await privateBridgePath(required(values["would-shorten-or-end"]));
  const frozen =
    command === "plan"
      ? null
      : parseBridgePlan(await readFile(required(values.plan), "utf8"), required(values.hash));
  const loadInputs = async (): Promise<BridgeInputs> => {
    let pending: unknown;
    if (command === "apply" && values.apply) {
      // Custody owns this executable and its Rails/queue credentials. It emits
      // a new complete HMAC envelope on EVERY batch, no raw jobs or addresses.
      const reader = required(values["pending-reader"]);
      if (!isAbsolute(reader)) throw new Error("pending reader must be absolute");
      const result = await exec(reader, [], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
      pending = JSON.parse(result.stdout) as unknown;
    } else pending = await jsonFile(required(values.pending));
    const parsed = pendingSchema.parse(pending);
    if (
      command === "apply" &&
      values.apply &&
      frozen &&
      (Date.parse(parsed.generatedAt) <= Date.parse(frozen.generatedAt) ||
        bridgeHash(canonicalBridge(parsed)) === frozen.pendingSha256)
    )
      throw new Error("apply requires newly captured pending deletion evidence");
    return {
      key,
      now: Date.now(),
      maxAgeMs: frozen?.maxAgeMs ?? maxAgeMs,
      pending: parsed,
      open: openSchema.parse(await jsonFile(openPath)),
      exhausted: exhaustedSchema.parse(await jsonFile(exhaustedPath)),
      canaries,
    };
  };
  // Validate custody evidence before opening any database connection.
  const inputs = await loadInputs();
  await privateBridgePath(required(values.held));
  const finish = async <T extends object>(output: T, context: BridgeInputs) => {
    const aggregate = { ...output, railsRepeatableReadAt: exported.manifest.exportedAt };
    await writeBridgePrivate(
      receiptPath,
      `${canonicalBridge({
        ...aggregate,
        exhaustedStripeSuffixes: context.exhausted.pairs
          .map((pair) => pair.stripeSubscriptionId.slice(-6))
          .toSorted(),
      })}\n`,
    );
    return aggregate;
  };
  const { db, target } = await connectBridge({
    raw: required(process.env["ACCESS_BRIDGE_DATABASE_URL"]),
    readerUsername: required(process.env["ACCESS_BRIDGE_READER_USERNAME"]),
    writerUsername: required(process.env["ACCESS_BRIDGE_WRITER_USERNAME"]),
    mode: command === "apply" && values.apply ? "write" : "read",
  });
  const snapshot = async () => {
    await db.beginTransaction();
    try {
      const result = await readBridgeSnapshot(db, writerEnabled);
      await db.commit();
      return result;
    } catch (error) {
      await db.rollback();
      throw error;
    }
  };
  try {
    if (command === "plan") {
      // Validate BOTH paths first, then write private held and plan files with
      // exclusive creation. Existing files are never truncated or chmodded.
      await privateBridgePath(required(values.held));
      await privateBridgePath(required(values.plan));
      const current = await snapshot();
      const draft = await buildBridgePlan({ rails: exported, snapshot: current, inputs, target });
      const baseline = await bridgeMismatch({ rails: exported, snapshot: current, inputs });
      const frozenPlan = freezeBridgePlan(draft);
      await writeBridgePrivate(required(values.held), `${canonicalBridge(draft.held)}\n`);
      await writeBridgePrivate(wouldPath, `${canonicalBridge(draft.would)}\n`);
      await writeBridgePrivate(required(values.plan), frozenPlan.text);
      return finish(
        {
          command,
          hash: frozenPlan.hash,
          counts: draft.counts,
          baseline,
          mappedExpiringWriterOff: draft.mappedExpiringWriterOff,
          exhaustedOutsideScope: draft.exhaustedOutsideScope,
          unmatchedPaid: draft.unmatchedPaid,
        },
        inputs,
      );
    }
    if (!frozen || frozen.target !== target || frozen.exportSha256 !== exported.sha256)
      throw new Error("frozen bridge plan target or export mismatch");
    if (command === "apply" && values.apply) {
      const { held: applyHeld, ...applied } = await applyBridgePlan({
        plan: frozen,
        rails: exported,
        target,
        store: bridgeMysqlStore(db, writerEnabled),
        loadInputs,
        apply: true,
        batchSize: z.coerce.number().int().positive().max(50).parse(values["batch-size"]),
      });
      // READ ONLY for the independent whole-scope recomputation after commit.
      await db.execute("SET SESSION TRANSACTION READ ONLY");
      const afterInputs = await loadInputs();
      const afterSnapshot = await snapshot();
      const after = await buildBridgePlan({
        rails: exported,
        snapshot: afterSnapshot,
        inputs: afterInputs,
        target,
      });
      const mismatch = await bridgeMismatch({
        rails: exported,
        snapshot: afterSnapshot,
        inputs: afterInputs,
      });
      await writeBridgePrivate(
        required(values.held),
        `${canonicalBridge([...after.held, ...applyHeld])}\n`,
      );
      await writeBridgePrivate(wouldPath, `${canonicalBridge(after.would)}\n`);
      await notify(mismatch);
      return finish(
        {
          command,
          planned: frozen.counts,
          current: after.counts,
          unmatchedPaid: after.unmatchedPaid,
          applied,
          mismatch,
        },
        afterInputs,
      );
    }
    const current = await snapshot();
    const mismatch = await bridgeMismatch({ rails: exported, snapshot: current, inputs });
    const draft = await buildBridgePlan({ rails: exported, snapshot: current, inputs, target });
    await writeBridgePrivate(required(values.held), `${canonicalBridge(draft.held)}\n`);
    await writeBridgePrivate(wouldPath, `${canonicalBridge(draft.would)}\n`);
    if (command === "readback") await notify(mismatch);
    return finish(
      { command, dryRun: true, counts: draft.counts, unmatchedPaid: draft.unmatchedPaid, mismatch },
      inputs,
    );
  } finally {
    await db.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await runAccessBridge(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if ("mismatch" in result && result.mismatch?.alarm) process.exitCode = 2;
  } catch {
    // DB drivers, Zod and child-process errors can include private values.
    console.error(
      "ACCESS_BRIDGE_FAILED: this run failed; earlier batches may have committed. Run independent readback before retrying. No private error details logged.",
    );
    process.exitCode = 1;
  }
}
