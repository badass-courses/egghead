#!/usr/bin/env node
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { execFile } from "node:child_process";
import { z } from "zod";
import { connectBridge } from "../apps/web/src/access/access-bridge-mysql";
import {
  bridgeHash,
  canonicalBridge,
  openSchema,
  pendingSchema,
  sequenceBridge,
} from "../apps/web/src/access/access-bridge-model";
import {
  approvedSchema,
  LiftInputError,
  parseReturnedProof,
  parseLiftPlan,
  planReturnedLifts,
  applyReturnedLifts,
} from "../apps/web/src/access/returned-payer-lift";
import { findLiftMembers } from "../apps/web/src/access/returned-payer-members";
import {
  readLiftSnapshot,
  readLiftRows,
  rearmErasureRows,
  returnedLiftMysqlStore,
} from "../apps/web/src/access/returned-payer-mysql";
import { privateBridgePath, writeBridgePrivate } from "./access-bridge";
import { parseSuppressionHashes } from "./erasure-suppression-file";
import { planConfirmedErasure, parseRearmPlan } from "./erasure-rearm-authority";

const exec = promisify(execFile);
function required(value: string | undefined) {
  if (!value) throw new Error("Returned lift required input missing");
  return value;
}
async function custodyFile(path: string) {
  const checked = await privateBridgePath(path);
  const file = await open(checked, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0)
      throw new Error("Returned lift input must be a private regular file");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}
async function custodyJson(path: string) {
  return JSON.parse(await custodyFile(path)) as unknown;
}
const collectorRefusal =
  /^RETURNED_PAYER_PROOF_REFUSED (step=[a-z_]{1,32} rows=\d{1,12} code=[a-z_]{1,40})$/m;
/** Runs a custody-owned executable. It gets its own reader capability, never the
 * target writer URL. */
export async function custodyReader(
  source: "proof" | "pending",
  path: string,
  extra: Record<string, string> = {},
  timeout = 60_000,
) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name !== "RETURNED_LIFT_DATABASE_URL"),
  );
  const captured = await exec(path, [], {
    encoding: "utf8",
    env: { ...env, NODE_ENV: process.env.NODE_ENV, ...extra },
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  }).catch((error: unknown) => {
    const detail = (name: string): unknown =>
      error instanceof Error ? Reflect.get(error, name) : null;
    // Too much output also kills the reader, but sets a code.
    if (detail("killed") === true && !detail("code"))
      throw new LiftInputError(
        `The ${source} reader ran for ${timeout / 1000} seconds and was stopped.`,
      );
    const stderr = detail("stderr");
    // Only a whole line in the collector's own shape: a step, a count and a code.
    const refusal =
      source === "proof" && typeof stderr === "string"
        ? collectorRefusal.exec(stderr)?.[1]
        : undefined;
    if (refusal) throw new LiftInputError(`The Rails proof script stopped at ${refusal}.`);
    throw new Error(`Returned ${source} reader unavailable`);
  });
  if (captured.stderr.trim())
    throw new Error(`Returned ${source} reader emitted unexpected diagnostics`);
  return captured.stdout;
}
function proofMaxAgeMs(seconds: string) {
  return z.coerce.number().int().positive().max(7200).parse(seconds) * 1000;
}
export async function runReturnedPayerLift(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      command: { type: "string", default: "plan" },
      candidates: { type: "string" },
      proof: { type: "string" },
      plan: { type: "string" },
      held: { type: "string" },
      members: { type: "string" },
      hash: { type: "string" },
      receipt: { type: "string" },
      "proof-reader": { type: "string" },
      "payers-only": { type: "boolean", default: false },
      approved: { type: "string" },
      approvals: { type: "string" },
      pending: { type: "string" },
      "pending-reader": { type: "string" },
      open: { type: "string" },
      hashes: { type: "string" },
      authority: { type: "string" },
      "authority-hash": { type: "string" },
      "max-age-seconds": { type: "string", default: "300" },
      apply: { type: "boolean", default: false },
    },
  });
  // An unset shell variable arrives as "", and must not read as "not given".
  for (const [name, value] of Object.entries(values))
    if (value === "") throw new LiftInputError(`--${name} is empty. Is its variable set?`);
  const command = z
    .enum(["candidates", "plan", "apply", "lift-check", "rearm", "members"])
    .parse(values.command);
  if (values.apply && command !== "apply" && command !== "rearm")
    throw new Error("Apply flag requires a write command");
  const key =
    command === "plan" || command === "apply" || command === "members"
      ? required(process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"])
      : "";
  if (command === "members") {
    required(values.proof);
    required(values.members);
  }
  // Validate the complete plan output contract before creating any custody artifact.
  if (command === "plan") {
    required(values.proof);
    required(values.plan);
    required(values.held);
    if ((values.approved === undefined) !== (values.approvals === undefined))
      throw new LiftInputError("--approved and --approvals go together: a list, and its outcome.");
    if ((values.pending === undefined) !== (values.open === undefined))
      throw new LiftInputError("--pending and --open go together. One alone misses requests.");
  }
  const plan =
    command === "apply"
      ? parseLiftPlan(await custodyFile(required(values.plan)), required(values.hash))
      : null;
  if (
    plan?.deletionRequestsSha256 === null &&
    (values.pending ?? values["pending-reader"] ?? values.open) !== undefined
  )
    throw new LiftInputError(
      "This plan didn't check for deletion requests, so apply can't either. Make a new plan with --pending and --open.",
    );
  const writing = (command === "apply" || command === "rearm") && values.apply;
  const { db, target } = await connectBridge({
    raw: required(process.env["RETURNED_LIFT_DATABASE_URL"]),
    readerUsername: required(process.env["RETURNED_LIFT_READER_USERNAME"]),
    writerUsername: required(process.env["RETURNED_LIFT_WRITER_USERNAME"]),
    mode: writing ? "write" : "read",
  });
  try {
    if (plan && plan.target !== target) throw new Error("Returned lift target drift");
    if (command === "lift-check") {
      const hashes = parseSuppressionHashes(await custodyFile(required(values.hashes)));
      if (!hashes.length) throw new Error("Empty lift check scope");
      const rows = await readLiftRows(db, hashes);
      const activeLifts = rows.filter((row) => row.liftedAt !== null).length;
      return {
        command,
        dryRun: true,
        checked: hashes.length,
        present: rows.length,
        activeLifts,
        missing: hashes.length - rows.length,
        nextCommand: activeLifts ? "pnpm erasure:rearm" : null,
        // A re-arm would lock them out of what they may be paying for.
        readFirst: activeLifts ? "docs/runbooks/returned-payer-lift.md#a-first-account-here" : null,
      };
    }
    if (command === "rearm") {
      const approved = writing
        ? parseRearmPlan(await custodyFile(required(values.plan)), required(values.hash))
        : null;
      const scope = approved
        ? approved.ops.map((op) => op.hmac)
        : parseSuppressionHashes(await custodyFile(required(values.hashes)));
      const draft = planConfirmedErasure({
        scope,
        authorityBytes: await custodyFile(required(values.authority)),
        authoritySha256: required(values["authority-hash"]),
        target,
        now: Date.now(),
      });
      if (!writing) {
        const rows = await readLiftRows(db, scope);
        if (
          draft.plan.ops.some((op) =>
            rows.some(
              (row) => row.hmac === op.hmac && row.liftedAt !== null && op.at <= row.liftedAt,
            ),
          )
        )
          throw new Error("Erasure event must be strictly after the active lift");
        await writeBridgePrivate(required(values.plan), draft.text);
        return {
          command,
          dryRun: true,
          planned: draft.plan.ops.length,
          activeLifts: rows.filter((row) => row.liftedAt !== null).length,
          planHash: draft.hash,
        };
      }
      if (!approved || draft.hash !== required(values.hash))
        throw new Error("Erasure scope or source drift");
      const receiptFile = await open(
        await privateBridgePath(required(values.receipt)),
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await db.beginTransaction();
        const counts = { rearmed: 0, alreadyArmed: 0 };
        try {
          await sequenceBridge(approved.ops, async (op) => {
            const result = await rearmErasureRows(db, {
              hmacs: [op.hmac],
              at: op.at,
              authority: op.authority,
              source: "confirmed_erasure",
              evidenceSha256: approved.authoritySha256,
              approvalSha256: required(values.hash),
            });
            counts.rearmed += result.rearmed;
            counts.alreadyArmed += result.alreadyArmed;
          });
          await db.commit();
        } catch (error) {
          await db.rollback();
          throw error;
        }
        const receipt = { command, dryRun: false, planHash: required(values.hash), ...counts };
        await receiptFile.writeFile(`${canonicalBridge(receipt)}\n`);
        await receiptFile.sync();
        return receipt;
      } finally {
        await receiptFile.close();
      }
    }
    if (command === "apply") {
      if (!plan) throw new Error("Returned lift plan missing");
      if (!writing) return { command, dryRun: true, planned: plan.ops.length, lifted: 0 };
      const reader = required(values["proof-reader"]);
      if (!isAbsolute(reader)) throw new Error("Proof reader must have an absolute path");
      if (
        plan.deletionRequestsSha256 !== null &&
        (!values["pending-reader"] || !values.open || !isAbsolute(values["pending-reader"]))
      )
        throw new LiftInputError(
          "This plan checked for deletion requests, so apply needs --pending-reader (an absolute path) and --open.",
        );
      const receiptFile = await open(
        await privateBridgePath(required(values.receipt)),
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        const result = await applyReturnedLifts({
          plan,
          hash: required(values.hash),
          target,
          key,
          store: returnedLiftMysqlStore(db),
          now: Date.now,
          loadProof: async (challenge) =>
            parseReturnedProof(
              await custodyReader("proof", reader, { RETURNED_LIFT_PROOF_CHALLENGE: challenge }),
            ),
          loadDeletionRequests: async () => ({
            pending: pendingSchema.parse(
              JSON.parse(await custodyReader("pending", required(values["pending-reader"]))),
            ),
            open: openSchema.parse(await custodyJson(required(values.open))),
          }),
        });
        const receipt = { command, dryRun: false, planHash: required(values.hash), ...result };
        await receiptFile.writeFile(`${canonicalBridge(receipt)}\n`);
        await receiptFile.sync();
        return receipt;
      } finally {
        await receiptFile.close();
      }
    }
    if (command === "members") {
      const proofText = await custodyFile(required(values.proof));
      const proof = parseReturnedProof(proofText);
      const maxAgeMs = proofMaxAgeMs(values["max-age-seconds"]);
      // The transaction covers the read alone, not the hashing of every address.
      await db.beginTransaction();
      let snapshot: Awaited<ReturnType<typeof readLiftSnapshot>>;
      try {
        snapshot = await readLiftSnapshot(db);
        await db.commit();
      } catch (error) {
        await db.rollback();
        throw error;
      }
      const rows = await findLiftMembers({ proof, snapshot, key, now: Date.now(), maxAgeMs });
      await writeBridgePrivate(
        required(values.members),
        `${canonicalBridge({
          format: "egghead-lift-members/v1",
          proofSha256: bridgeHash(proofText),
          capturedAt: proof.capturedAt,
          rows,
        })}\n`,
      );
      return {
        command,
        dryRun: true,
        membersRead: snapshot.users.length,
        lifted: rows.length,
        withoutMemberAtAddress: rows.filter((row) => row.members.length === 0).length,
        withoutRailsAccount: rows.filter((row) => row.railsUserIds.length === 0).length,
        withSeveralRailsAccounts: rows.filter((row) => row.railsUserIds.length > 1).length,
      };
    }
    await db.beginTransaction();
    try {
      if (command === "candidates") {
        const rows = await readLiftRows(db);
        await writeBridgePrivate(
          required(values.candidates),
          `${canonicalBridge({
            format: "egghead-returned-payer-candidates/v1",
            hmacs: rows.map((row) => row.hmac),
          })}\n`,
        );
        await db.commit();
        return { command, dryRun: true, listed: rows.length };
      }
      const snapshot = await readLiftSnapshot(db);
      const proof = parseReturnedProof(await custodyFile(required(values.proof)));
      const maxAgeMs = proofMaxAgeMs(values["max-age-seconds"]);
      const draft = await planReturnedLifts({
        proof,
        snapshot,
        target,
        key,
        now: Date.now(),
        maxAgeMs,
        payersOnly: values["payers-only"],
        ...(values.approved
          ? { approved: approvedSchema.parse(await custodyJson(values.approved)) }
          : {}),
        ...(values.pending && values.open
          ? {
              deletionRequests: {
                pending: pendingSchema.parse(await custodyJson(values.pending)),
                open: openSchema.parse(await custodyJson(values.open)),
              },
            }
          : {}),
      });
      await writeBridgePrivate(required(values.plan), draft.text);
      await writeBridgePrivate(required(values.held), `${canonicalBridge(draft.held)}\n`);
      if (values.approvals)
        await writeBridgePrivate(values.approvals, `${canonicalBridge(draft.approvalOutcomes)}\n`);
      await db.commit();
      return {
        command,
        dryRun: true,
        planHash: draft.hash,
        currentPayers: {
          listed: draft.counts.paidListed,
          planned: draft.counts.paidPlanned,
          held: draft.counts.paidHeld,
          alreadyLifted: draft.counts.paidAlreadyLifted,
        },
        counts: draft.counts,
      };
    } catch (error) {
      await db.rollback();
      throw error;
    }
  } finally {
    await db.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await runReturnedPayerLift(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if ("activeLifts" in result && result.command === "lift-check" && result.activeLifts > 0)
      process.exitCode = 2;
  } catch (error) {
    if (error instanceof LiftInputError) console.error(`RETURNED_LIFT_REFUSED: ${error.message}`);
    console.error(
      "RETURNED_LIFT_FAILED: no private details logged. A commit may have succeeded before receipt creation failed; independently read back the approved plan before retrying.",
    );
    process.exitCode = 1;
  }
}
