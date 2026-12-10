#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { readPaidPrivate, reservePaidOutputs } from "./access-bridge-private";
import {
  canonicalBridge,
  bridgeHash,
  sequenceBridge,
  sameGrant,
} from "../apps/web/src/access/access-bridge-model";
import { connectBridge, readBridgeSnapshot } from "../apps/web/src/access/access-bridge-mysql";
import {
  parsePaidReceipt,
  rollbackNewPaid,
  paidAuthAuditSchema,
  paidUserMatches,
  requirePaidRollbackApproval,
} from "../apps/web/src/access/access-bridge-new-paid-store";
const options = {
  "rollback-created-paid-users": { type: "boolean", default: false },
  apply: { type: "boolean", default: false },
  receipt: { type: "string" },
  "receipt-id": { type: "string" },
  hash: { type: "string" },
  "auth-audit": { type: "string" },
  "rollback-kept": { type: "string" },
  "rollback-receipt": { type: "string" },
} as const;
function required(value: string | undefined) {
  if (!value) throw new Error("paid rollback required input missing");
  return value;
}
export async function runNewPaidRollback(argv: string[]) {
  const { values } = parseArgs({ args: argv, options, strict: true });
  const approval = process.env["EGGHEAD_ACCESS_BRIDGE_ROLLBACK_NEW_PAID_USERS_APPROVED"];
  requirePaidRollbackApproval(values["rollback-created-paid-users"], approval);
  const writerEnabled =
    z.enum(["0", "1"]).parse(process.env["EGGHEAD_GRANT_WRITER_ENABLED"]) === "1";
  const paths: Record<string, string> = {};
  if (values.apply) {
    paths["kept"] = required(values["rollback-kept"]);
    paths["receipt"] = required(values["rollback-receipt"]);
  }
  const outputs = await reservePaidOutputs(paths);
  try {
    const { db, target } = await connectBridge({
      raw: required(process.env["ACCESS_BRIDGE_DATABASE_URL"]),
      readerUsername: required(process.env["ACCESS_BRIDGE_READER_USERNAME"]),
      writerUsername: required(process.env["ACCESS_BRIDGE_WRITER_USERNAME"]),
      mode: values.apply ? "write" : "read",
    });
    try {
      const text = await readPaidPrivate(required(values.receipt));
      const receipt = parsePaidReceipt(
        text,
        required(values["receipt-id"]),
        required(values.hash),
        target,
      );
      if (!values.apply) {
        const current = await readBridgeSnapshot(db, writerEnabled);
        const checks = await sequenceBridge(
          receipt.entries,
          async ({ op }) =>
            (await paidUserMatches(db, op, false)) &&
            sameGrant(current.entitlements.find((row) => row.id === op.grant.id) ?? null, op.grant),
        );
        return {
          command: "rollback",
          dryRun: true,
          checked: checks.length,
          drift: checks.filter((valid) => !valid).length,
          uncertain: receipt.uncertain,
        };
      }
      const parsedAudit = values["auth-audit"]
        ? paidAuthAuditSchema.safeParse(JSON.parse(await readPaidPrivate(values["auth-audit"])))
        : null;
      const audit = parsedAudit?.success ? parsedAudit.data : null;
      await outputs.append("receipt", {
        type: "rollback-header",
        receiptId: receipt.header.receiptId,
        sourceHash: bridgeHash(text),
        target,
        startedAt: new Date().toISOString(),
      });
      const result = await rollbackNewPaid({
        flag: true,
        approval,
        db,
        writerEnabled,
        receipt,
        audit,
        journal: (event) => outputs.append("receipt", event),
      });
      await outputs.append("kept", result.kept);
      return {
        command: "rollback",
        grantsEnded: result.grantsEnded,
        grantsAlreadyExpired: result.grantsAlreadyExpired,
        usersDeleted: result.usersDeleted,
        kept: result.kept.length,
        user_kept_no_signin_audit: result.kept.filter(
          (row) => row.reason === "user_kept_no_signin_audit",
        ).length,
        uncertain: result.uncertain,
      };
    } finally {
      await db.end();
    }
  } finally {
    await outputs.close();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await runNewPaidRollback(process.argv.slice(2));
    console.log(canonicalBridge(result));
    if (result.uncertain > 0 || ("drift" in result && result.drift > 0)) process.exitCode = 2;
  } catch {
    console.error(
      "PAID_ROLLBACK_FAILED: earlier grants may have ended; run independent receipt readback before retry. Private custody evidence is required.",
    );
    process.exitCode = 1;
  }
}
