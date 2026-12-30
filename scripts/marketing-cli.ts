import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { and, eq, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import { z } from "zod";
import {
  assertCommerceWritesAllowed,
  assertDatabaseUrlForRuntime,
} from "../apps/web/src/db/local-docker";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
import { users } from "../apps/web/src/db/schema";
import { checkMarker } from "../apps/web/src/marketing/marker";
import {
  blockKey,
  eventDigest,
  marketingEnabled,
  marketingError,
  marketingKey,
  saveMarketingOptOutIn,
  validIdentifier,
} from "../apps/web/src/marketing/opt-out";
import { paidPrivatePath, readPaidPrivate, writeBridgePrivate } from "./access-bridge-private";
import { connect } from "./erasure-cb-store";
import { compareFile } from "./marketing-compare";
import { loadFile, readInput, utc, type Report } from "./marketing-import";
import { assertSuppressionKey } from "./member-email-change";

const text = { type: "string" } as const;
const apply = { type: "boolean", default: false } as const;
const flags = {
  import: { file: text, apply, plan: text },
  compare: { file: text, differences: text },
  link: { user: text, contact: text, profile: text, "refused-at": text, apply },
  contact: { row: text, output: text },
};

async function run(argv: string[], report: Report) {
  if (!marketingEnabled()) throw new Error();
  marketingKey();
  const mode = z.enum(["import", "compare", "link", "contact"]).parse(argv[0]);
  const { values, tokens } = parseArgs({
    tokens: true,
    args: argv.slice(1),
    options: { ...flags.import, ...flags.compare, ...flags.link, ...flags.contact },
  });
  const args = tokens.flatMap((token) => (token.kind === "option" ? [token.name] : []));
  if (args.some((k) => !Object.hasOwn(flags[mode], k)) || new Set(args).size !== args.length)
    throw new Error();
  if (mode === "import" && (values.apply !== (values.plan !== undefined) || values.plan === ""))
    throw new Error();
  const key =
    mode === "compare" || mode === "contact"
      ? "MARKETING_READER_DATABASE_URL"
      : "MARKETING_WRITER_DATABASE_URL";
  const url = z.string().min(1).parse(process.env[key]);
  if (values.apply) {
    if (process.env["EGGHEAD_DB_READ_ONLY"]) throw new Error();
    assertCommerceWritesAllowed(url);
  } else assertDatabaseUrlForRuntime(url);
  const file = values.file ?? "";
  const bytes = mode === "link" || mode === "contact" ? "" : await readPaidPrivate(file);
  const lines = mode === "compare" ? readInput(bytes, report) : [];
  const connection = await connect(url, values.apply ? "read-write" : "read-only");
  try {
    const db = drizzle(connection);
    await assertSuppressionKey(connection, blockKey());
    if (mode === "contact") {
      await checkMarker(db, marketingKey());
      const [row] = await db
        .select({ identifier: stops.identifier })
        .from(stops)
        .where(
          and(
            eq(stops.id, z.uuid().parse(values.row)),
            eq(stops.source, "mail-page"),
            eq(stops.kind, "contact"),
            isNull(stops.originalId),
            isNull(stops.endedAt),
          ),
        );
      const id = z
        .string()
        .regex(/^co_(?:[0-9a-z]{13}|[0-9a-f]{20})$/)
        .parse(row?.identifier);
      await writeBridgePrivate(await paidPrivatePath(z.string().parse(values.output)), id + "\n");
      return 0;
    }
    return await (mode === "link"
      ? link(db, values, report)
      : mode === "compare"
        ? compareFile(db, lines, z.string().parse(values.differences), report)
        : loadFile(db, url, file, bytes, report, values.plan));
  } finally {
    await connection.end();
  }
}

export async function runMarketing(argv: string[], emit: (text: string) => void = console.log) {
  const report: Report = {};
  const exit = await run(argv, report).catch(() => {
    report["code"] ??= "UNAVAILABLE";
    return 2;
  });
  if (argv[0] !== "contact") emit(JSON.stringify(report));
  return exit;
}

async function link(
  db: MySql2Database,
  values: {
    user?: string;
    contact?: string;
    profile?: string;
    "refused-at"?: string;
    apply: boolean;
  },
  report: Report,
) {
  const userId = z.string().regex(validIdentifier).parse(values.user);
  const refusedAt = utc.parse(values["refused-at"]);
  if ((values.contact === undefined) === (values.profile === undefined)) throw new Error();
  const kind = values.contact ? "contact" : "cio";
  const identifier = z
    .string()
    .regex(validIdentifier)
    .parse(values.contact?.toLowerCase() ?? values.profile);
  const source = "operator-link";
  const owner = alias(stops, "owner");
  const eventId = JSON.stringify([kind, identifier, userId, refusedAt]);
  const eventKey = eventDigest(source, eventId);
  const checkAndLink = () =>
    db.transaction(
      async (tx) => {
        await checkMarker(tx, marketingKey(), values.apply);
        const query = tx.select({ id: users.id }).from(users).where(eq(users.id, userId));
        const [user] = await (values.apply ? query.for("update") : query);
        if (user?.id !== userId) {
          report["code"] = "MEMBER_MISSING";
          throw new Error();
        }
        const links = tx
          .select({
            user: owner.identifier,
            userEnded: owner.endedAt,
            ended: stops.endedAt,
            event: stops.eventKey,
          })
          .from(stops)
          .leftJoin(
            owner,
            and(
              eq(owner.eventKey, stops.eventKey),
              eq(owner.kind, "user"),
              isNull(owner.originalId),
            ),
          )
          .where(
            and(eq(stops.identifier, identifier), eq(stops.kind, kind), eq(stops.source, source)),
          );
        const existing = await (values.apply ? links.for("update") : links);
        if (existing.some((row) => row.user !== userId)) {
          report["code"] = "LINK_CONFLICT";
          throw new Error();
        }
        const skip = existing.some(
          (row) => row.event === eventKey || (!row.ended && !row.userEnded),
        );
        report["existing"] = Number(skip);
        if (!skip && values.apply)
          await saveMarketingOptOutIn(tx, {
            userId,
            source,
            refusedAt,
            eventId,
            ...(kind === "contact" ? { contactGuids: [identifier] } : { cioIds: [identifier] }),
          });
        return Number(!skip && values.apply);
      },
      { isolationLevel: "repeatable read" },
    );
  const attempt = async (left: number): Promise<number> => {
    try {
      return await checkAndLink();
    } catch (error) {
      if (left && marketingError(error).errno === 1213) return attempt(left - 1);
      throw error;
    }
  };
  report["written"] = await attempt(3);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await runMarketing(process.argv.slice(2));
