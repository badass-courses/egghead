import { isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { z } from "zod";
import { readPaidPrivate, reservePaidOutputs } from "./access-bridge-private";
import { parseRailsAccessExport, projectionIds } from "../apps/web/src/access/rails-access-delta";
import {
  pendingSchema,
  openSchema,
  exhaustedSchema,
  canariesSchema,
  canonicalBridge,
  sequenceBridge,
  sameGrant,
  type BridgeInputs,
} from "../apps/web/src/access/access-bridge-model";
import {
  buildNewPaidPlan,
  requireNewPaidApproval,
  paidEvidenceSchema,
  cardTestingSchema,
  freezePaidPlan,
  parsePaidPlan,
} from "../apps/web/src/access/access-bridge-new-paid";
import {
  applyNewPaidPlan,
  parsePaidReceipt,
  paidUserMatches,
  readPaidOrganization,
  readPaidMembership,
  readPaidBindings,
} from "../apps/web/src/access/access-bridge-new-paid-store";
import { connectBridge, readBridgeSnapshot } from "../apps/web/src/access/access-bridge-mysql";
const exec = promisify(execFile);
const options = {
  command: { type: "string", default: "plan" },
  "create-new-paid-users": { type: "boolean", default: false },
  apply: { type: "boolean", default: false },
  "import-cutoff": { type: "string" },
  "paid-evidence": { type: "string" },
  "paid-reader": { type: "string" },
  "card-testing": { type: "string" },
  export: { type: "string" },
  plan: { type: "string" },
  hash: { type: "string" },
  "plan-hash": { type: "string" },
  "held-for-support": { type: "string" },
  pending: { type: "string" },
  "pending-reader": { type: "string" },
  open: { type: "string" },
  canaries: { type: "string" },
  exhausted: { type: "string" },
  receipt: { type: "string" },
  "receipt-id": { type: "string" },
  "max-age-seconds": { type: "string", default: "7200" },
} as const;
function required(value: string | undefined) {
  if (!value) throw new Error("new paid bridge required input missing");
  return value;
}
async function privateJson(path: string | undefined): Promise<unknown> {
  return JSON.parse(await readPaidPrivate(required(path))) as unknown;
}
async function capture(path: string | undefined): Promise<unknown> {
  const reader = required(path);
  if (!isAbsolute(reader)) throw new Error("custody reader must be absolute");
  return JSON.parse(
    (await exec(reader, [], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout,
  ) as unknown;
}
export async function runNewPaidBridge(argv: string[]) {
  const { values } = parseArgs({ args: argv, options, strict: true });
  const approval = process.env["EGGHEAD_ACCESS_BRIDGE_CREATE_NEW_PAID_USERS_APPROVED"];
  requireNewPaidApproval(values["create-new-paid-users"], approval);
  // Revocation is not a mode of this command. Its own entrypoint and approval
  // live in access-bridge-new-paid-rollback.ts.
  const command = z.enum(["plan", "apply", "readback"]).parse(values.command);
  if (values.apply && command !== "apply") throw new Error("write flag requires apply");
  const writerEnabled =
    z.enum(["0", "1"]).parse(process.env["EGGHEAD_GRANT_WRITER_ENABLED"]) === "1";
  const write = values.apply && command === "apply";
  const paths: Record<string, string> = {};
  if (command === "plan" || command === "apply")
    paths["held"] = required(values["held-for-support"]);
  if (command === "plan") paths["plan"] = required(values.plan);
  if (write) paths["receipt"] = required(values.receipt);
  // Reserve EVERY private output exclusively before connecting, not after a
  // successful SQL commit. Existing output files refuse without a mutation.
  const outputs = await reservePaidOutputs(paths);
  try {
    const { db, target } = await connectBridge({
      raw: required(process.env["ACCESS_BRIDGE_DATABASE_URL"]),
      readerUsername: required(process.env["ACCESS_BRIDGE_READER_USERNAME"]),
      writerUsername: required(process.env["ACCESS_BRIDGE_WRITER_USERNAME"]),
      mode: write ? "write" : "read",
    });
    try {
      if (command === "readback") {
        const receipt = parsePaidReceipt(
          await readPaidPrivate(required(values.receipt)),
          required(values["receipt-id"]),
          required(values.hash),
          target,
          parsePaidPlan(
            await readPaidPrivate(required(values.plan)),
            required(values["plan-hash"]),
          ),
          required(values["plan-hash"]),
        );
        await db.beginTransaction();
        try {
          const current = await readBridgeSnapshot(db, writerEnabled);
          const checks = await sequenceBridge(receipt.entries, async ({ op }) => {
            const graph =
              op.kind === "create_user" ||
              (canonicalBridge(await readPaidOrganization(db, op.organization.id, false)) ===
                canonicalBridge(op.organization) &&
                canonicalBridge(await readPaidMembership(db, op.membership.id, false)) ===
                  canonicalBridge(op.membership));
            return (
              (await paidUserMatches(db, op, false)) &&
              graph &&
              sameGrant(
                current.entitlements.find((row) => row.id === op.grant.id) ?? null,
                op.grant,
              )
            );
          });
          await db.commit();
          const drift = checks.filter((valid) => !valid).length;
          return {
            command,
            mode: "new-paid-users",
            checked: checks.length,
            drift,
            uncertain: receipt.uncertain,
            alarm: drift > 0 || receipt.uncertain > 0,
          };
        } catch (error) {
          await db.rollback();
          throw error;
        }
      }
      const rails = parseRailsAccessExport(await readPaidPrivate(required(values.export)));
      const cutoff = z.iso.datetime({ offset: true }).parse(required(values["import-cutoff"]));
      const frozen =
        command === "plan"
          ? null
          : parsePaidPlan(await readPaidPrivate(required(values.plan)), required(values.hash));
      if (frozen && frozen.cutoff !== cutoff)
        throw new Error("import cutoff differs from frozen plan");
      if (frozen && !write) {
        if (
          frozen.target !== target ||
          frozen.exportSha256 !== rails.sha256 ||
          frozen.exportedAt !== rails.manifest.exportedAt
        )
          throw new Error("frozen preview target/source mismatch");
        await outputs.append("held", []);
        return {
          command,
          mode: "new-paid-users",
          dryRun: true,
          artifactOnly: true,
          candidates: frozen.ops.length,
          create_user: frozen.ops.filter((op) => op.kind === "create_user").length,
          create_account_for_existing_user: frozen.ops.filter(
            (op) => op.kind === "create_account_for_existing_user",
          ).length,
          emailHistoryGaps: frozen.emailHistoryGaps,
        };
      }
      const maxAgeMs =
        frozen?.maxAgeMs ??
        z.coerce.number().int().positive().parse(values["max-age-seconds"]) * 1000;
      const canaries = canariesSchema.parse(await privateJson(values.canaries));
      const key = required(process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
      const loadInputs = async (): Promise<BridgeInputs> => {
        const pending = pendingSchema.parse(
          write ? await capture(values["pending-reader"]) : await privateJson(values.pending),
        );
        const open = openSchema.parse(await privateJson(values.open));
        const exhausted = exhaustedSchema.parse(await privateJson(values.exhausted));
        return { key, now: Date.now(), maxAgeMs, canaries, pending, open, exhausted };
      };
      const readPaid = async () => ({
        evidence: paidEvidenceSchema.parse(
          write ? await capture(values["paid-reader"]) : await privateJson(values["paid-evidence"]),
        ),
        cardTesting: cardTestingSchema.parse(await privateJson(values["card-testing"])),
      });
      const inputs = await loadInputs();
      const proof = await readPaid();
      await db.beginTransaction();
      const snapshot = await readBridgeSnapshot(db, writerEnabled);
      snapshot.users = await readPaidBindings(db, false);
      const orgIds = [
        ...new Set(
          rails.subscriptions
            .filter((sub) =>
              proof.evidence.subjects.some(
                (subject) => subject.railsAccountSubscriptionId === sub.railsAccountSubscriptionId,
              ),
            )
            .flatMap((sub) =>
              sub.railsAccountId ? [projectionIds.organization(sub.railsAccountId)] : [],
            ),
        ),
      ];
      const organizationRows = (
        await sequenceBridge(orgIds, (id) => readPaidOrganization(db, id, false))
      ).filter((row) => row !== null);
      await db.commit();
      inputs.now = Date.now();
      const draft = await buildNewPaidPlan({
        rails,
        target,
        snapshot,
        inputs,
        cutoff,
        ...proof,
        organizationRows,
      });
      const counts = {
        create_user: draft.ops.filter((op) => op.kind === "create_user").length,
        create_account_for_existing_user: draft.ops.filter(
          (op) => op.kind === "create_account_for_existing_user",
        ).length,
      };
      if (command === "plan") {
        const prepared = freezePaidPlan(draft);
        await outputs.append("plan", prepared.plan);
        await outputs.append("held", draft.held);
        return {
          command,
          mode: "new-paid-users",
          hash: prepared.hash,
          candidates: draft.ops.length,
          ...counts,
          held: draft.held.length,
          emailHistoryGaps: draft.emailHistoryGaps,
          railsRepeatableReadAt: rails.manifest.exportedAt,
        };
      }
      if (!frozen) throw new Error("new paid apply requires frozen plan");
      const receiptId = randomUUID();
      await outputs.append("receipt", {
        type: "header",
        format: "egghead-new-paid-receipt/v2",
        receiptId,
        target,
        planHash: required(values.hash),
        startedAt: new Date().toISOString(),
      });
      const result = await applyNewPaidPlan({
        flag: true,
        approval,
        db,
        writerEnabled,
        plan: frozen,
        context: { rails, target },
        loadInputs,
        readPaid,
        journal: (event) => outputs.append("receipt", event),
      });
      const holds = [
        ...new Map([...draft.held, ...result.held].map((row) => [row.railsUserId, row])).values(),
      ];
      await outputs.append("held", holds);
      return {
        command,
        mode: "new-paid-users",
        created: result.created,
        create_account_for_existing_user: result.createAccountForExistingUser,
        held: holds.length,
        emailHistoryGaps: draft.emailHistoryGaps,
        railsRepeatableReadAt: rails.manifest.exportedAt,
      };
    } finally {
      await db.end();
    }
  } finally {
    await outputs.close();
  }
}
