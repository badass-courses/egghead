// Database half of the shared address rule (erasure-cb-shared-address.ts). Reads only.
import { z } from "zod";
import {
  legacyIdentityHmac,
  normalizeLegacyIdentityEmail,
} from "../apps/web/src/signup/legacy-identity-hmac";
import { releasedRailsIds } from "../apps/web/src/signup/signup-route";
import { date } from "./erasure-cb-date";
import {
  LEGACY_INDEX_TABLE,
  legacyIndexSubject,
  type LegacyIndexAccess,
} from "./erasure-cb-legacy-index";
import { deletedRailsIds } from "./erasure-cb-legacy-index-db";
import type { Match, RailsFacts } from "./erasure-cb-model";
import { onlyRailsAccount, railsNeverKnew } from "./erasure-cb-native-request";
import { judgeNeighbour, railsIdSchema, type Neighbour } from "./erasure-cb-shared-address";
import { deadlineTimeout, queryRows, type Db } from "./erasure-cb-store";

const indexRows = z.array(
  z.object({
    emailHmac: z.string(),
    railsUserId: railsIdSchema,
    paying: z.union([z.literal(0), z.literal(1)]),
  }),
);
const railsIdRows = z.array(z.object({ railsUserId: railsIdSchema }));
const marks = (values: readonly string[]) => values.map(() => "?").join(", ");

/** What the evidence for the address says about this other old account. */
function askedFor(
  facts: RailsFacts | undefined,
  railsUserId: string,
): Parameters<typeof judgeNeighbour>[0]["askedFor"] {
  if (!facts) return "unclear";
  // Rails deleted the person, and every other login there now is newer than that.
  if (facts.newerRailsAccounts !== undefined || railsNeverKnew(facts)) return "no";
  const only = onlyRailsAccount(facts);
  if (only === null) return "unclear";
  // Another login has the address, and Rails gives it to only one.
  if (only !== railsUserId) return "no";
  // An opt-out or a contact can lead here too, long after the login moved on.
  return facts.loginAtAddress === true || facts.erasureAt !== null ? "yes" : "unclear";
}

const usedSince = (facts: RailsFacts | undefined, requestedAt: string | null | undefined) => {
  const asked = date(requestedAt) ?? NaN;
  return [facts?.userCreatedAt, facts?.lastSignInAt].some((at) => (date(at) ?? -Infinity) > asked);
};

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
  /** The person's own facts, with the time they asked. */
  rail: RailsFacts | undefined;
  /** What Rails has at the address, whoever's it is. */
  atAddress: RailsFacts | undefined;
  deadlineAt: number;
}): Promise<Neighbour[]> {
  const { db, access, key, match, atAddress } = input;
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
  const ids = [
    ...new Set(
      railsIdRows
        .parse(
          await read(
            `SELECT CAST(railsUserId AS CHAR) AS railsUserId FROM ${LEGACY_INDEX_TABLE} WHERE emailHmac IN (${marks(own.emailHmacs)})`,
            [...own.emailHmacs],
          ),
        )
        .map((row) => row.railsUserId)
        .filter((railsUserId) => !own.railsUserIds.includes(railsUserId)),
    ),
  ].toSorted();
  if (!ids.length) return [];
  // All their rows: a plan can be on one at another address.
  const rows = indexRows.parse(
    await read(
      `SELECT emailHmac, CAST(railsUserId AS CHAR) AS railsUserId, hasLiveRailsSubscription AS paying FROM ${LEGACY_INDEX_TABLE} WHERE railsUserId IN (${marks(ids)})`,
      ids,
    ),
  );

  const deleted = await deletedRailsIds(db, access, ids, input.deadlineAt);
  const accountsHere = new Set(
    railsIdRows
      .parse(
        await read(
          `SELECT CAST(legacyRailsUserId AS CHAR) AS railsUserId FROM egghead_User WHERE legacyRailsUserId IN (${marks(ids)})`,
          ids,
        ),
      )
      .map((row) => row.railsUserId),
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
                    // Somebody who left was deleted by hand, so the record doesn't say
                    // whose the row is. The evidence has to.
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
    const hasAccountHere = accountsHere.has(railsUserId);
    const asked = askedFor(atAddress, railsUserId);
    const paysOnOldSite =
      theirs.some((row) => row.paying === 1) ||
      (asked === "yes" && atAddress?.subscriptions.some((plan) => plan.live) === true);
    const { goes, hold } = judgeNeighbour({
      deleted: deleted.has(railsUserId),
      released: theirs
        .filter((row) => own.emailHmacs.includes(row.emailHmac))
        .every((row) => left.get(row.emailHmac)?.has(railsUserId) === true),
      askedFor: asked,
      hasAccountHere,
      paysOnOldSite,
      usedSince: usedSince(atAddress, input.rail?.erasureAt),
    });
    const theirFacts = goes === "account" ? atAddress : undefined;
    return {
      railsUserId,
      hasAccountHere,
      paysOnOldSite,
      goes,
      hold,
      customerIds: theirFacts?.customerIds ?? [],
      subscriptionIds: theirFacts?.subscriptionIds ?? [],
    };
  });
}

/** Of these logins, the ones the index has at the address they are named with. */
export async function listedRailsIds(
  db: Db,
  access: LegacyIndexAccess,
  logins: readonly { readonly emails: readonly string[]; readonly railsUserId: string }[],
): Promise<ReadonlySet<string>> {
  if (access.kind !== "keyed" || !logins.length) return new Set();
  const pairs = (
    await Promise.all(
      logins.map(async ({ emails, railsUserId }) =>
        (
          await Promise.all(
            [...new Set(emails.map(normalizeLegacyIdentityEmail))]
              .filter(Boolean)
              .map((email) => legacyIdentityHmac(email, access.key)),
          )
        ).map((emailHmac) => [emailHmac, railsUserId]),
      ),
    )
  ).flat();
  if (!pairs.length) return new Set();
  const rows = await queryRows(
    db,
    `SELECT CAST(railsUserId AS CHAR) AS railsUserId FROM ${LEGACY_INDEX_TABLE} WHERE (emailHmac, railsUserId) IN (${pairs.map(() => "(?, ?)").join(", ")})`,
    pairs.flat(),
  );
  return new Set(railsIdRows.parse(rows).map((row) => row.railsUserId));
}
