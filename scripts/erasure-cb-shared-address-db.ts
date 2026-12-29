// Database half of the shared address rule (erasure-cb-shared-address.ts). Reads only.
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  legacyIdentityHmac,
  normalizeLegacyIdentityEmail,
} from "../apps/web/src/signup/legacy-identity-hmac";
import { releasedRailsIds } from "../apps/web/src/signup/signup-route";
import { date } from "./erasure-cb-date";
import {
  LEGACY_INDEX_RUN_TABLE,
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
    // DATETIME holds UTC. The load read its export before this.
    loadedAt: z.string().transform((text) => Date.parse(`${text.replace(" ", "T")}Z`)),
  }),
);
const railsIdRows = z.array(z.object({ railsUserId: railsIdSchema }));
const listedRows = z.array(z.object({ emailHmac: z.string(), railsUserId: railsIdSchema }));
const marks = (values: readonly string[]) => values.map(() => "?").join(", ");

/** What the evidence for the address says about this other old account. */
function askedFor(
  facts: RailsFacts | undefined,
  railsUserId: string,
): Parameters<typeof judgeNeighbour>[0]["askedFor"] {
  if (!facts) return "unclear";
  // Rails deleted the person, and every other login there now is newer than that. If
  // it's the deleted one that isn't theirs, nobody here asked for that deletion.
  if (facts.newerRailsAccounts !== undefined)
    return facts.ownRailsUserId === railsUserId ? "unclear" : "no";
  if (railsNeverKnew(facts)) return "no";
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
  /** What Rails has at an address, by its suppression hash, whoever's it is. */
  factsAt: (hmac: string) => RailsFacts | undefined;
  evidenceTakenAt: number;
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
      `SELECT i.emailHmac AS emailHmac, CAST(i.railsUserId AS CHAR) AS railsUserId, i.hasLiveRailsSubscription AS paying, CAST(r.startedDbAt AS CHAR) AS loadedAt FROM ${LEGACY_INDEX_TABLE} AS i INNER JOIN ${LEGACY_INDEX_RUN_TABLE} AS r ON r.seq = i.sourceRunSeq WHERE i.railsUserId IN (${marks(ids)})`,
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

  // The account here and a login of theirs (egghead_Account) can have different
  // addresses, so each is judged by its own evidence. Who left it: by the rule
  // sign-up uses.
  const email = typeof user?.["email"] === "string" ? user["email"] : "";
  const addresses = await Promise.all(
    [...new Set([email, ...match.rawEmails].map(normalizeLegacyIdentityEmail))]
      .filter(Boolean)
      .map(async (address) => ({
        emailHmac: await legacyIdentityHmac(address, access.key),
        facts: input.factsAt(await suppressionHmac(address, key)),
        left: input.tables.has("egghead_MemberEmailChange")
          ? await releasedRailsIds(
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
              // whose the row is.
              if (error instanceof z.ZodError) return "unreadable" as const;
              throw error;
            })
          : new Set<string>(),
      })),
  );
  return ids.map((railsUserId) => {
    const theirs = rows.filter((row) => row.railsUserId === railsUserId);
    const hasAccountHere = accountsHere.has(railsUserId);
    const shared = addresses.filter(({ emailHmac }) =>
      theirs.some((row) => row.emailHmac === emailHmac),
    );
    const answers = new Set(shared.map(({ facts }) => askedFor(facts, railsUserId)));
    const [answer = "unclear"] = answers;
    // It began to pay since the evidence, as far as anybody can tell.
    const newlyPays = theirs.some(
      (row) => row.paying === 1 && !(row.loadedAt < input.evidenceTakenAt),
    );
    // Two addresses with a yes each: nothing says which facts are whole.
    const asked =
      answers.size > 1 || (answer === "yes" && (shared.length > 1 || newlyPays))
        ? "unclear"
        : answer;
    // A yes means that Rails' facts are this account's, whole, and no older than the
    // index: then they decide who pays, with Stripe. The index can still say so from
    // before a plan ended, and sealed it always will.
    const facts = asked === "yes" ? shared[0]?.facts : undefined;
    const paysInRails = facts ? facts.subscriptions.some((plan) => plan.live) : null;
    const { goes, hold } = judgeNeighbour({
      deleted: deleted.has(railsUserId),
      released:
        shared.length > 0 &&
        shared.every(({ left }) => left !== "unreadable" && left.has(railsUserId))
          ? "yes"
          : shared.some(({ left }) => left === "unreadable")
            ? "unreadable"
            : "no",
      askedFor: asked,
      hasAccountHere,
      paysInRails: paysInRails === true,
      usedSince: usedSince(facts, input.rail?.erasureAt),
    });
    const theirFacts = goes === "account" ? facts : undefined;
    return {
      railsUserId,
      hasAccountHere,
      paysInRails,
      paysInIndex: theirs.some((row) => row.paying === 1),
      goes,
      hold,
      customerIds: theirFacts?.customerIds ?? [],
      subscriptionIds: theirFacts?.subscriptionIds ?? [],
    };
  });
}

/**
 * Of these logins, the ones the index has at the address they are named with: the
 * address's suppression hash, and the Rails id. The same id at another address
 * doesn't count, also if that one is theirs too.
 */
export async function listedRailsIds(
  db: Db,
  access: LegacyIndexAccess,
  key: string,
  logins: readonly {
    readonly hmac: string;
    readonly emails: readonly string[];
    readonly railsUserId: string;
  }[],
): Promise<ReadonlyMap<string, string>> {
  if (access.kind !== "keyed" || !logins.length) return new Map();
  const pairs = (
    await Promise.all(
      logins.map(async ({ hmac, emails, railsUserId }) =>
        (
          await Promise.all(
            [...new Set(emails.map(normalizeLegacyIdentityEmail))]
              .filter(Boolean)
              .map(async (email) => ({
                at: await suppressionHmac(email, key),
                emailHmac: await legacyIdentityHmac(email, access.key),
              })),
          )
        ).flatMap(({ at, emailHmac }) => (at === hmac ? [{ hmac, emailHmac, railsUserId }] : [])),
      ),
    )
  ).flat();
  if (!pairs.length) return new Map();
  const rows = await queryRows(
    db,
    `SELECT emailHmac, CAST(railsUserId AS CHAR) AS railsUserId FROM ${LEGACY_INDEX_TABLE} WHERE (emailHmac, railsUserId) IN (${pairs.map(() => "(?, ?)").join(", ")})`,
    pairs.flatMap(({ emailHmac, railsUserId }) => [emailHmac, railsUserId]),
  );
  const listed = listedRows.parse(rows);
  return new Map(
    pairs
      .filter((pair) =>
        listed.some(
          (row) => row.emailHmac === pair.emailHmac && row.railsUserId === pair.railsUserId,
        ),
      )
      .map(({ hmac, railsUserId }) => [hmac, railsUserId]),
  );
}
