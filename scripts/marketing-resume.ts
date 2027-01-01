import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { eq, getTableColumns, inArray, or, sql, type SQL } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import { z } from "zod";
import { parseBetaAuthEmail } from "../apps/web/src/coursebuilder/beta-auth-email-identity";
import { reportSources, storedPreferences } from "../apps/web/src/coursebuilder/customer-io";
import { erasureSuppression } from "../apps/web/src/db/erasure-suppression";
import {
  assertCommerceWritesAllowed,
  assertDatabaseUrlForRuntime,
} from "../apps/web/src/db/local-docker";
import {
  marketingOptOut as stops,
  marketingSavedChoice as saved,
} from "../apps/web/src/db/marketing-opt-out";
import { memberEmailChanges as moves } from "../apps/web/src/db/member-email-changes";
import { users } from "../apps/web/src/db/schema";
import { checkMarker } from "../apps/web/src/marketing/marker";
import {
  blockKey,
  eventDigest,
  marketingEnabled,
  marketingKey,
  matches,
  validIdentifier,
} from "../apps/web/src/marketing/opt-out";
import { source as page } from "../apps/web/src/marketing/page-choices";
import { paidPrivatePath, readPaidPrivate, writeBridgePrivate } from "./access-bridge-private";
import { connect } from "./erasure-cb-store";
import { databaseTarget } from "./legacy-identity-index";
import { utc } from "./marketing-import";
import { assertSuppressionKey } from "./member-email-change";

class Refusal extends Error {}
function requireCheck(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Refusal(code);
}

const contact = z
  .string()
  .toLowerCase()
  .regex(/^co_(?:[0-9a-z]{13}|[0-9a-f]{20})$/);
const request = z
  .strictObject({
    userId: z.string().regex(validIdentifier).optional(),
    contactId: contact.optional(),
    email: z.string().max(254),
    verified: z.literal(true),
    front: z.string().regex(/^cnv_[a-zA-Z0-9]{1,100}$/),
    requestedAt: utc,
    contacts: z.array(contact).max(20),
    profiles: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,255}$/)).max(20),
  })
  .refine(
    ({ userId, contactId, contacts, profiles }) =>
      !(userId && contactId) &&
      (!contactId || contacts.includes(contactId)) &&
      contacts.length === new Set(contacts).size &&
      profiles.length === new Set(profiles).size,
  );
type Request = z.infer<typeof request>;
type Tx = Pick<MySql2Database, "select" | "update" | "execute">;
const limit = 500;

async function snapshot(tx: Tx, input: Request, lock: boolean, undo: boolean) {
  const { userId, contactId, contacts, profiles } = input;
  const parsed = parseBetaAuthEmail(input.email);
  requireCheck(parsed.success, "INVALID_REQUEST");
  const email = parsed.data;
  const members = tx
    .select({
      id: users.id,
      email: users.email,
      contact: users.legacyContactId,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(
      or(
        eq(users.email, email),
        userId ? eq(users.id, userId) : undefined,
        inArray(users.legacyContactId, contacts),
      ),
    )
    .limit(2);
  const found = await (lock ? members.for("update") : members);
  const [member] = found;
  requireCheck(!userId || member?.id === userId, "MEMBER_MISSING");
  requireCheck(
    found.length < 2 &&
      (!member ||
        (normalizeSuppressionEmail(member.email) === email &&
          !!member.createdAt &&
          member.createdAt <= input.requestedAt &&
          (!member.contact || contacts.includes(member.contact.toLowerCase())))),
    "IDENTITY_CONFLICT",
  );
  requireCheck(!member || userId, "MEMBER_REQUIRED");
  const hash = await suppressionHmac(email, blockKey());
  const block = tx
    .select({ id: erasureSuppression.hmac })
    .from(erasureSuppression)
    .where(eq(erasureSuppression.hmac, hash));
  requireCheck(!(await (lock ? block.for("share") : block)).length, "BLOCKED");
  const [any] = await tx.select({ id: erasureSuppression.hmac }).from(erasureSuppression).limit(1);
  requireCheck(any, "BLOCKS_EMPTY");
  const [move] = await tx
    .select({ id: moves.id })
    .from(moves)
    .where(or(eq(moves.oldHmac, hash), eq(moves.newHmac, hash)))
    .limit(1);
  requireCheck(!move, "ADDRESS_CHANGED");

  const address = await suppressionHmac(email, marketingKey());
  const targets: Parameters<typeof matches>[0] = [{ kind: "address", identifier: address }];
  if (member) targets.push({ kind: "user", identifier: member.id });
  for (const identifier of contacts) targets.push({ kind: "contact", identifier });
  for (const identifier of profiles) targets.push({ kind: "cio", identifier });

  // Check entire events. The verified list bounds the operation, even when
  // the database links one of these identifiers to a second person.
  const read = async (where: SQL | undefined) => {
    const query = tx
      .select({
        ...getTableColumns(stops),
        deliveredAt: sql<string | null>`deliveredAt`,
        confirmedAt: sql<string | null>`endConfirmedAt`,
      })
      .from(stops)
      .where(where)
      .orderBy(stops.id)
      .limit(limit + 1);
    const result = await (lock ? query.for("update") : query);
    requireCheck(result.length <= limit, "REVIEW_SIZE");
    return result;
  };
  const direct = await read(matches(targets));
  const rows = await read(inArray(stops.eventKey, [...new Set(direct.map((r) => r.eventKey))]));
  requireCheck(
    rows.length === direct.length &&
      rows.every((r) => targets.some((t) => t.kind === r.kind && t.identifier === r.identifier)),
    "IDENTITY_CONFLICT",
  );
  if (contactId)
    requireCheck(
      rows.some((r) => !r.originalId && r.kind === "contact" && r.identifier === contactId),
      "CONTACT_UNPROVEN",
    );
  else if (!userId)
    requireCheck(
      rows.some((r) => !r.originalId && r.kind === "address" && r.identifier === address),
      "ADDRESS_UNPROVEN",
    );
  if (!undo)
    requireCheck(
      !rows.some((r) => !r.endedAt && r.refusedAt >= input.requestedAt),
      "NEWER_REFUSAL",
    );
  // Page jobs name a user or contact. Report jobs name the first open
  // original, in id order. Extra rows from discovery have no job.
  const reports = new Set<string>();
  for (const row of rows) {
    if (row.endedAt || row.originalId) continue;
    const work = row.source === page && (row.kind === "user" || row.kind === "contact");
    const report = row.source === reportSources.refusal && !reports.has(row.eventKey);
    if (report) reports.add(row.eventKey);
    requireCheck(!(work || report) || row.deliveredAt, "DELIVERY_PENDING");
  }
  const choices = tx
    .select()
    .from(saved)
    .where(
      or(
        inArray(saved.cioId, profiles),
        inArray(
          saved.refusalId,
          rows.map((r) => r.id),
        ),
      ),
    )
    .orderBy(saved.cioId)
    .limit(profiles.length + 1);
  const preferences = await (lock ? choices.for("update") : choices);
  requireCheck(
    preferences.every(
      (p) => profiles.includes(p.cioId) && rows.some((r) => r.id === p.refusalId && !r.originalId),
    ),
    "IDENTITY_CONFLICT",
  );
  return { member, rows, preferences };
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;
// A copy at signup cannot establish who owned a contact or profile.
function needsSecondCheck({ member, rows }: Snapshot, { contacts, profiles }: Request) {
  const legacy = member?.contact?.toLowerCase();
  const direct = rows.filter((r) => !r.originalId);
  const known = new Set(
    direct
      .filter(
        (r) =>
          r.kind === "address" ||
          r.kind === "user" ||
          (r.kind === "contact" && r.identifier === legacy),
      )
      .map((r) => r.eventKey),
  );
  const proven = (kind: "contact" | "cio", id: string) =>
    direct.some((r) => r.kind === kind && r.identifier === id && known.has(r.eventKey));
  // The provider instructions include listed profiles even without a local refusal.
  return (
    contacts.filter((id) => id !== legacy && !proven("contact", id)).length +
    profiles.filter((id) => !proven("cio", id)).length
  );
}

function instructions(input: Request, { rows, preferences }: Snapshot) {
  const supportStop = rows.some((r) => r.source === "support" && !r.endedAt);
  const profiles = input.profiles.map((cioId) => {
    const pref = preferences.find((p) => p.cioId === cioId);
    const events = new Set(
      rows
        .filter((r) => r.kind === "cio" && r.identifier === cioId && !r.originalId)
        .map((r) => r.eventKey),
    );
    if (!pref) {
      const refusalIds = rows
        .filter((r) => !r.endedAt && r.deliveredAt && events.has(r.eventKey))
        .map((r) => r.id);
      return {
        cioId,
        unsubscribed: false,
        choices: supportStop ? "ask the person" : "leave as they are",
        ...(refusalIds.length ? { refusalIds } : {}),
      };
    }
    const original = rows.find((r) => r.id === pref.refusalId);
    requireCheck(
      original &&
        events.has(original.eventKey) &&
        pref.readAt >= original.refusedAt &&
        pref.readAt <= input.requestedAt,
      "CHOICES_UNKNOWN",
    );
    const raw: unknown = typeof pref.choices === "string" ? JSON.parse(pref.choices) : pref.choices;
    const parsed = storedPreferences.safeParse(raw);
    requireCheck(
      parsed.success &&
        isDeepStrictEqual(raw, parsed.data) &&
        (Object.keys(parsed.data.channels ?? {}).length ||
          Object.keys(parsed.data.topics ?? {}).length),
      "CHOICES_UNKNOWN",
    );
    // The first saved choices can predate a manual stop or a later change of topics.
    if (supportStop || original.endedAt)
      return { cioId, unsubscribed: false, choices: "ask the person" };
    return { cioId, unsubscribed: false, choices: parsed.data };
  });
  return { profiles };
}

async function run(args: string[]) {
  const text = { type: "string" } as const;
  const flag = { type: "boolean", default: false } as const;
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: { file: text, plan: text, apply: flag, undo: flag, "read-back": flag, output: text },
  });
  const { file, plan, apply, undo, output } = values;
  const verify = values["read-back"];
  const names = tokens.flatMap((t) => (t.kind === "option" ? [t.name] : []));
  requireCheck(
    new Set(names).size === names.length &&
      file &&
      !(verify && (apply || undo)) &&
      verify === (output !== undefined) &&
      (!verify || !!output) &&
      (apply || verify) === (plan !== undefined) &&
      (plan === undefined || /^[a-f0-9]{64}$/.test(plan)),
    "ARGUMENTS",
  );
  const bytes = await readPaidPrivate(file);
  const parsed = request.safeParse(JSON.parse(bytes));
  requireCheck(parsed.success, "INVALID_REQUEST");
  const input = parsed.data;
  const age = Date.now() - input.requestedAt.getTime();
  requireCheck(age >= 0 && (undo || verify || age <= 30 * 86400000), "REQUEST_TIME");
  const url = process.env["MARKETING_WRITER_DATABASE_URL"];
  requireCheck(url && marketingEnabled(), "CONFIGURATION");
  const target = databaseTarget(url);
  for (const name of ["DATABASE_URL", "MARKETING_LIST_DATABASE_URL"]) {
    const site = process.env[name];
    requireCheck(!site || databaseTarget(site) !== target, "OPERATOR_REQUIRED");
  }
  if (apply) {
    requireCheck(!process.env["EGGHEAD_DB_READ_ONLY"], "READ_ONLY");
    assertCommerceWritesAllowed(url);
  } else assertDatabaseUrlForRuntime(url);
  const key = eventDigest("support", bytes);
  const db = await connect(url, apply ? "read-write" : "read-only");
  try {
    const result = await drizzle(db).transaction(
      async (tx) => {
        if (apply)
          await tx.execute(
            sql`SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id=1 FOR SHARE`,
          );
        await assertSuppressionKey(db, blockKey());
        await checkMarker(tx, marketingKey(), apply);
        const state = await snapshot(tx, input, apply, undo);
        const own = (r: Snapshot["rows"][number]) =>
          r.endReason === "support" &&
          r.endingKey === key &&
          r.endedAt?.getTime() === input.requestedAt.getTime();
        const selected = state.rows.filter((r) =>
          undo || verify ? own(r) : !r.endedAt && r.refusedAt < input.requestedAt,
        );
        const clear = { endedAt: null, endReason: null, endingKey: null };
        // Readback reconstructs the approved before-image from exactly this request's changes.
        const rows = verify ? state.rows.map((r) => (own(r) ? { ...r, ...clear } : r)) : state.rows;
        const digest = eventDigest(
          "support-plan-v5",
          target,
          key,
          undo ? "undo" : "resume",
          JSON.stringify({ ...state, rows }),
        );
        requireCheck(plan === undefined || plan === digest, "PLAN_CHANGED");
        requireCheck(selected.length, "NOTHING_TO_CHANGE");
        // Run the same checks before a single row can change and on readback.
        let ask = 0;
        if (!undo) {
          const guide = instructions(input, { ...state, rows });
          if (verify) {
            requireCheck(
              state.rows.every((r) => r.endedAt),
              "READBACK_INCOMPLETE",
            );
            return { guide };
          }
          requireCheck(!state.rows.some(own), "ALREADY_APPLIED");
          ask = guide.profiles.filter((p) => p.choices === "ask the person").length;
        }
        if (apply) {
          const [write] = await tx
            .update(stops)
            .set(
              undo ? clear : { endedAt: input.requestedAt, endReason: "support", endingKey: key },
            )
            .where(
              inArray(
                stops.id,
                selected.map((r) => r.id),
              ),
            );
          requireCheck(write.affectedRows === selected.length, "WRITE_INCOMPLETE");
        }
        return {
          plan: digest,
          selected: selected.length,
          changed: apply ? selected.length : 0,
          byHand: undo ? 0 : needsSecondCheck(state, input),
          ask,
        };
      },
      { isolationLevel: "repeatable read" },
    );
    if ("guide" in result) {
      requireCheck(output, "ARGUMENTS");
      await writeBridgePrivate(await paidPrivatePath(output), JSON.stringify(result.guide) + "\n");
      return { verified: true, profiles: input.profiles.length };
    }
    return result;
  } finally {
    await db.end();
  }
}

export async function runResume(args: string[], emit: (text: string) => void = console.log) {
  try {
    emit(JSON.stringify(await run(args)));
    return 0;
  } catch (error) {
    emit(JSON.stringify({ code: error instanceof Refusal ? error.message : "UNAVAILABLE" }));
    return 2;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await runResume(process.argv.slice(2));
