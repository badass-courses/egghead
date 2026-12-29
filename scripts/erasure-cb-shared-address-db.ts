// Database half of the shared address rule (erasure-cb-shared-address.ts). Reads only.
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  legacyIdentityHmac,
  normalizeLegacyIdentityEmail,
} from "../apps/web/src/signup/legacy-identity-hmac";
import { releasedRailsIds } from "../apps/web/src/signup/signup-route";
import {
  LEGACY_INDEX_TABLE,
  legacyIndexSubject,
  type LegacyIndexAccess,
} from "./erasure-cb-legacy-index";
import { deletedRailsIds } from "./erasure-cb-legacy-index-db";
import type { Match, RailsFacts } from "./erasure-cb-model";
import {
  judgeNeighbour,
  railsIdSchema,
  type Neighbour,
  type SharedAddressAnswer,
} from "./erasure-cb-shared-address";
import { deadlineTimeout, queryRows, type Db } from "./erasure-cb-store";

const indexRows = z.array(
  z.object({
    emailHmac: z.string(),
    railsUserId: railsIdSchema,
    paying: z.union([z.literal(0), z.literal(1)]),
  }),
);
const accountRows = z.array(z.object({ railsUserId: railsIdSchema, email: z.string() }));
const marks = (values: readonly string[]) => values.map(() => "?").join(", ");

/**
 * Every other old account the index has at this person's addresses, and what
 * becomes of its rows. A row that lands after this read isn't in the answer, and
 * the planner holds on it.
 */
export async function readNeighbours(input: {
  db: Db;
  /** Names of the tables there are: before its DDL no email change was recorded. */
  tables: ReadonlySet<string>;
  key: string;
  access: LegacyIndexAccess;
  id: string;
  match: Match;
  rail: RailsFacts | undefined;
  answers: readonly SharedAddressAnswer[];
  /** Suppression HMACs of everyone somebody asked to delete. */
  requested: ReadonlySet<string>;
  deadlineAt: number;
}): Promise<Neighbour[]> {
  const { db, access, key, match } = input;
  if (access.kind !== "keyed") return [];
  const read = (sql: string, values: string[]) =>
    queryRows(
      db,
      sql,
      values,
      deadlineTimeout(input.deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
    );
  const user = (await read("SELECT * FROM egghead_User WHERE id = ?", [input.id]))[0];
  const own = await legacyIndexSubject(access, {
    user,
    rawEmails: match.rawEmails,
    rail: input.rail,
  });
  if (!own.emailHmacs.length) return [];
  const rows = indexRows
    .parse(
      await read(
        `SELECT emailHmac, CAST(railsUserId AS CHAR) AS railsUserId, hasLiveRailsSubscription AS paying FROM ${LEGACY_INDEX_TABLE} WHERE emailHmac IN (${marks(own.emailHmacs)})`,
        [...own.emailHmacs],
      ),
    )
    .filter((row) => !own.railsUserIds.includes(row.railsUserId));
  const ids = [...new Set(rows.map((row) => row.railsUserId))].toSorted();
  if (!ids.length) return [];

  const deleted = await deletedRailsIds(db, access, ids, input.deadlineAt);
  const accounts = await Promise.all(
    accountRows
      .parse(
        await read(
          `SELECT CAST(legacyRailsUserId AS CHAR) AS railsUserId, email FROM egghead_User WHERE legacyRailsUserId IN (${marks(ids)})`,
          ids,
        ),
      )
      .map(async ({ railsUserId, email }) => ({
        railsUserId,
        requested: input.requested.has(await suppressionHmac(email, key)),
      })),
  );

  // Who left which of these addresses, by the rule sign-up uses.
  const email = typeof user?.["email"] === "string" ? user["email"] : "";
  const left = new Map(
    input.tables.has("egghead_MemberEmailChange")
      ? await Promise.all(
          [...new Set([email, ...match.rawEmails].map(normalizeLegacyIdentityEmail))]
            .filter(Boolean)
            .map(
              async (address) =>
                [
                  await legacyIdentityHmac(address, access.key),
                  await releasedRailsIds(
                    {
                      query: async (sql, values) => [
                        await read(sql, z.array(z.string()).parse(values)),
                        null,
                      ],
                    },
                    address,
                    key,
                  ).catch((error: unknown) => {
                    // Somebody who left was deleted by hand, so nobody can say whose
                    // the row is. It holds this person, not the whole run.
                    if (error instanceof z.ZodError) return new Set<string>();
                    throw error;
                  }),
                ] as const,
            ),
        )
      : [],
  );
  return ids.map((railsUserId) => {
    const theirs = rows.filter((row) => row.railsUserId === railsUserId);
    const accountsHere = accounts.filter((account) => account.railsUserId === railsUserId);
    const paysOnOldSite = theirs.some((row) => row.paying === 1);
    const { goes, hold } = judgeNeighbour({
      deleted: deleted.has(railsUserId),
      released: theirs.every((row) => left.get(row.emailHmac)?.has(railsUserId) === true),
      paysOnOldSite,
      accountsHere,
      answer: input.answers.find(
        (answer) => answer.hmac === match.hmac && answer.railsUserId === railsUserId,
      )?.is,
    });
    return {
      railsUserId,
      hasAccountHere: accountsHere.length > 0,
      paysOnOldSite,
      goes,
      hold,
    };
  });
}
