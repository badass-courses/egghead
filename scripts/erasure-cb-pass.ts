// Dry-run by default. Production execution belongs to Lockjaw, not the app runtime.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { buildPlan, keyed, publicReceipt, sha, type StripeEvidence } from "./erasure-cb-model";
import { connect, inventory, mutate, verifyChange, snapshot, type Db } from "./erasure-cb-store";
import { readStripe } from "./erasure-cb-stripe";
import { sequence } from "./erasure-cb-sequence";
import { suppressionHmac } from "@egghead/core/erasure-suppression";

const backupSchema = z.object({
  source: z.string(),
  database: z.string().min(1),
  branch: z.string().regex(/^erasure-backup-[a-z0-9-]+$/),
  restoredFromBackup: z.literal(true),
  verifiedBy: z.literal("Lockjaw"),
  verifiedAt: z.iso.datetime(),
  dataReadbackSha256: z.string().regex(/^[a-f0-9]{64}$/),
  destroyPolicy: z.literal("7 days after clean readback"),
  approval: z.string().min(1),
});
const receiptSchema = z.object({
  asOf: z.iso.datetime(),
  source: z.string(),
  schema: z.string(),
  expected: z.number().int().nonnegative(),
  matched: z.number().int().nonnegative(),
  groups: z.object({ returned: z.number(), paid: z.number(), delete: z.number() }),
  commitment: z.string(),
});
const sealedSchema = z.object({ iv: z.string(), tag: z.string(), ciphertext: z.string() });
const pinnedPlanSchema = z.object({
  receiptSha256: z.string(),
  targets: z.array(
    z.object({ id: z.string(), hmac: z.string(), group: z.enum(["returned", "paid", "delete"]) }),
  ),
});
function cipherKey(key: string) {
  return new Uint8Array(
    hkdfSync("sha256", key, "egghead-erasure-cb-v1", "private-target-plan", 32),
  );
}
export function sealPlan(value: unknown, key: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(key), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return JSON.stringify({
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    ciphertext: ciphertext.toString("hex"),
  });
}
export function openPlan(value: string, key: string): unknown {
  const sealed = sealedSchema.parse(JSON.parse(value));
  const decipher = createDecipheriv("aes-256-gcm", cipherKey(key), Buffer.from(sealed.iv, "hex"));
  decipher.setAuthTag(Buffer.from(sealed.tag, "hex"));
  return JSON.parse(
    Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertext, "hex")),
      decipher.final(),
    ]).toString(),
  );
}
export function sourceFingerprint(raw: string, key: string): string {
  const url = new URL(raw);
  return keyed({ host: url.hostname, port: url.port || "3306", database: url.pathname }, key);
}
export function assertApplicable(input: {
  receipt: ReturnType<typeof publicReceipt>;
  pinned: z.infer<typeof receiptSchema>;
  expectedSha: string;
  actualSha: string;
}) {
  if (input.expectedSha !== input.actualSha) throw new Error("receipt SHA mismatch");
  if (
    input.receipt.source !== input.pinned.source ||
    input.receipt.schema !== input.pinned.schema ||
    input.receipt.commitment !== input.pinned.commitment ||
    input.receipt.groups.delete !== input.pinned.groups.delete
  )
    throw new Error("fresh recount differs");
  if (input.receipt.matched !== input.receipt.expected) throw new Error("unexpected matched count");
  if (
    input.receipt.blockers.length ||
    input.receipt.targets.some((t) => t.group === "delete" && t.blockers.length > 0)
  )
    throw new Error("unresolved erasure coverage");
}
async function capture(
  db: Db,
  input: { key: string; asOf: number; stripe: StripeEvidence },
  lock = false,
) {
  const columns = await inventory(db);
  const data = await snapshot(db, columns, lock);
  return { columns, data, plan: await buildPlan({ ...input, columns, snapshot: data }) };
}
async function main() {
  const args = parseArgs({
    options: {
      apply: { type: "boolean", default: false },
      receipt: { type: "string" },
      "receipt-sha": { type: "string" },
      "sealed-plan": { type: "string" },
      "backup-proof": { type: "string" },
      "backup-sha": { type: "string" },
      out: { type: "string" },
      expected: { type: "string", default: "113" },
    },
  }).values;
  const key = z.string().min(1).parse(process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
  const raw = z.string().min(1).parse(process.env["ERASURE_CB_DATABASE_URL"]);
  const stripeKey = z.string().min(1).parse(process.env["ERASURE_STRIPE_READ_KEY"]);
  const out = z.string().min(1).parse(args.out);
  const expected = z.coerce.number().int().nonnegative().parse(args.expected);
  const pinnedBytes = args.apply ? await readFile(z.string().parse(args.receipt), "utf8") : null;
  const pinned = pinnedBytes === null ? null : receiptSchema.parse(JSON.parse(pinnedBytes));
  const asOf = pinned ? Date.parse(pinned.asOf) : Date.now();
  if (Date.now() - asOf > 86400000 || asOf > Date.now())
    throw new Error("receipt expired or future dated");
  const source = sourceFingerprint(raw, key);
  let backup: z.infer<typeof backupSchema> | null = null;
  if (args.apply) {
    if (process.env["EGGHEAD_ERASURE_OPERATOR"] !== "Lockjaw")
      throw new Error("apply is Lockjaw-only");
    const bytes = await readFile(z.string().parse(args["backup-proof"]), "utf8");
    if (sha(bytes) !== args["backup-sha"]) throw new Error("backup proof SHA mismatch");
    backup = backupSchema.parse(JSON.parse(bytes));
    const backupAge = Date.now() - Date.parse(backup.verifiedAt);
    if (
      backup.source !== source ||
      backup.database !== new URL(raw).pathname.slice(1) ||
      backupAge < 0 ||
      backupAge > 3600000
    )
      throw new Error("backup proof is not fresh for this source");
  }
  const db = await connect(raw);
  try {
    // Consistent DB snapshot. Stripe and MySQL cannot share a snapshot: refresh Stripe
    // immediately before each transaction below, and keep commerce writers stopped.
    await db.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    const columns = await inventory(db);
    const data = await snapshot(db, columns);
    const targets = new Set(
      (data["egghead_ErasureSuppression"] ?? [])
        .filter((r) => r["liftedAt"] === null)
        .map((r) => z.string().parse(r["hmac"])),
    );
    const linkedCustomers = new Map<string, Set<string>>();
    const userHmacs = new Map(
      await Promise.all(
        (data["egghead_User"] ?? []).map(
          async (row) =>
            [
              z.string().parse(row["id"]),
              await suppressionHmac(z.string().parse(row["email"]), key),
            ] as const,
        ),
      ),
    );
    const currentUserHmacs = new Set(userHmacs.values());
    for (const hmac of targets) if (!currentUserHmacs.has(hmac)) targets.delete(hmac);
    for (const customer of data["egghead_MerchantCustomer"] ?? []) {
      const hmac = userHmacs.get(z.string().parse(customer["userId"]));
      const providerId = z.string().parse(customer["identifier"]);
      if (!hmac || !targets.has(hmac) || !providerId.startsWith("cus_")) continue;
      const matches = linkedCustomers.get(providerId) ?? new Set<string>();
      matches.add(hmac);
      linkedCustomers.set(providerId, matches);
    }
    const stripeInput = {
      key: stripeKey,
      hmacKey: key,
      targets,
      linkedCustomers,
      onLive: () =>
        console.log(JSON.stringify({ event: "support_fault", liveSubscriptionFound: true })),
    };
    const stripe = await readStripe(stripeInput);
    const plan = await buildPlan({ snapshot: data, columns, key, asOf, stripe });
    await db.commit();
    const receipt = publicReceipt({
      plan,
      key,
      source,
      schema: sha(columns),
      asOf,
      expected: pinned?.expected ?? expected,
    });
    if (!args.apply) {
      const bytes = `${JSON.stringify(receipt, null, 2)}\n`;
      await writeFile(out, bytes, { mode: 0o600, flag: "wx" });
      await writeFile(
        `${out}.sealed-plan`,
        sealPlan(
          {
            receiptSha256: sha(bytes),
            targets: plan.candidates.map(({ id, hmac, group }) => ({ id, hmac, group })),
          },
          key,
        ),
        { mode: 0o600, flag: "wx" },
      );
      console.log(
        JSON.stringify({
          event: "dry_run",
          sha256: sha(bytes),
          groups: receipt.groups,
          matched: receipt.matched,
          liveSubscriptions: receipt.liveSubscriptions,
          blockers:
            receipt.blockers.length + receipt.targets.reduce((n, t) => n + t.blockers.length, 0),
          expectedCountMatches: receipt.matched === expected,
        }),
      );
      if (receipt.matched !== expected) process.exitCode = 2;
      return;
    }
    if (!pinned || pinnedBytes === null || !backup) throw new Error("apply prerequisites missing");
    const pinnedSha = sha(pinnedBytes);
    assertApplicable({
      receipt,
      pinned,
      actualSha: pinnedSha,
      expectedSha: z.string().parse(args["receipt-sha"]),
    });
    const sealed = pinnedPlanSchema.parse(
      openPlan(await readFile(z.string().parse(args["sealed-plan"]), "utf8"), key),
    );
    if (
      sealed.receiptSha256 !== pinnedSha ||
      keyed(sealed.targets, key) !==
        keyed(
          plan.candidates.map(({ id, hmac, group }) => ({ id, hmac, group })),
          key,
        )
    )
      throw new Error("pinned exact target set differs");
    // Reserve the append-only journal BEFORE the first mutation; partial completion is
    // visible if a later transaction fails. No raw IDs or provider data are recorded.
    const journal = async (value: unknown) =>
      writeFile(out, `${JSON.stringify(value)}\n`, { flag: "a", mode: 0o600 });
    await writeFile(out, "", { flag: "wx", mode: 0o600 });
    await journal({
      event: "apply_started",
      receiptSha256: pinnedSha,
      backupBranch: backup.branch,
      destroyPolicy: backup.destroyPolicy,
    });
    const completed = new Set<string>();
    await sequence(
      plan.candidates.filter((c) => c.group === "delete"),
      async (candidate) => {
        const freshStripe = await readStripe(stripeInput);
        await db.beginTransaction();
        let transactionState: "open" | "commit-acknowledged" = "open";
        try {
          // Lock the snapshot including gaps: no insert into an unexamined identity table
          // can race a delete. This is deliberately a maintenance operation, not an online job.
          const current = await capture(db, { key, asOf, stripe: freshStripe }, true);
          if (
            sha(current.columns) !== receipt.schema ||
            keyed(current.plan.candidates, key) !==
              keyed(
                plan.candidates.filter((c) => !completed.has(c.id)),
                key,
              )
          )
            throw new Error("remaining exact target set drift");
          const live = current.plan.candidates.find((c) => c.id === candidate.id);
          if (
            !live ||
            keyed(live, key) !== keyed(candidate, key) ||
            live.group !== "delete" ||
            current.plan.blockers.length
          )
            throw new Error("per-user fresh recount differs");
          const changes = live.changes.toSorted(
            (a, b) => Number(a.table === "egghead_User") - Number(b.table === "egghead_User"),
          );
          await sequence(changes, (change) => mutate(db, change));
          await sequence(changes, (change) => verifyChange(db, change));
          const after = await capture(db, { key, asOf, stripe: freshStripe }, true);
          if (after.plan.candidates.some((c) => c.id === candidate.id))
            throw new Error("user readback failed");
          for (const protectedUser of plan.candidates.filter((c) => c.group !== "delete")) {
            const readback = after.plan.candidates.find((c) => c.id === protectedUser.id);
            if (!readback || keyed(readback, key) !== keyed(protectedUser, key))
              throw new Error("protected group changed");
          }
          await db.commit();
          transactionState = "commit-acknowledged";
          completed.add(candidate.id);
          await journal({
            event: "user_committed",
            prefix: candidate.hmac.slice(0, 16),
            rows: changes.length,
          });
        } catch {
          if (transactionState === "open") await db.rollback();
          await journal({
            event: "stopped",
            prefix: candidate.hmac.slice(0, 16),
            transactionState,
            outcome:
              transactionState === "open"
                ? "rollback requested; recount to resolve transport ambiguity"
                : "committed; journal failed",
          });
          throw new Error("apply stopped; inspect aggregate journal before resuming");
        }
      },
    );
    const finalStripe = await readStripe(stripeInput);
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    const final = await capture(db, { key, asOf, stripe: finalStripe });
    await db.commit();
    const deleteIds = new Set(plan.candidates.filter((c) => c.group === "delete").map((c) => c.id));
    if (final.plan.candidates.some((c) => deleteIds.has(c.id)))
      throw new Error("final delete-set readback failed");
    if (
      keyed(final.plan.candidates, key) !==
        keyed(
          plan.candidates.filter((c) => c.group !== "delete"),
          key,
        ) ||
      final.plan.blockers.length
    )
      throw new Error("final protected readback drift");
    const cleanAt = Date.now();
    await journal({
      event: "clean_readback",
      remainingDeleteUsers: 0,
      backupBranch: backup.branch,
      destroyAfter: new Date(cleanAt + 7 * 86400000).toISOString(),
    });
  } finally {
    await db.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error(
      JSON.stringify({
        event: "erasure_cb_pass_failed",
        detail:
          "No database/provider errors or personal data are logged; check operator prerequisites and receipt.",
      }),
    );
    process.exitCode = 1;
  });
}
