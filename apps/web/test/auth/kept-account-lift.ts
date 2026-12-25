import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { ids, railsUser } from "../../../../scripts/access-delta.fixtures";
import { applyBridgePlan } from "../../src/access/access-bridge-apply";
import {
  bridgeRows,
  bridgeMysqlStore,
  BRIDGE_MYSQL_INTEGER_OPTIONS,
  readBridgeSnapshot,
} from "../../src/access/access-bridge-mysql";
import { sequenceBridge } from "../../src/access/access-bridge-model";
import { buildBridgePlan } from "../../src/access/access-bridge-plan";
import { parseRailsAccessExport } from "../../src/access/rails-access-delta";
import {
  applyReturnedLifts,
  deletionRequestsSchema,
  planReturnedLifts,
} from "../../src/access/returned-payer-lift";
import { readLiftSnapshot, returnedLiftMysqlStore } from "../../src/access/returned-payer-mysql";
import { returnedProofSchema } from "../../src/access/returned-payer-proof";

/** Made-up people. The spare, Rails user 10, was deleted. Then the member, Rails
 * user 20, moved the account they pay with onto the spare's address. */
export const KEPT_EMAIL = "kept-wiring@example.test";
export const KEPT_ID = ids.user("20");
const SPARE_ID = ids.user("10");
const SPARE_EMAIL = "user_10_aabb0011@example.com";
const TARGET = "f".repeat(64);
const minutes = (count: number) => count * 60_000;

const deletions = (generatedAt: string) =>
  deletionRequestsSchema.parse({
    pending: {
      format: "egghead-bridge-pending/v1",
      generatedAt,
      coverage: ["queues", "scheduled", "retry", "dead"],
      hmacs: [],
    },
    open: { format: "egghead-bridge-open/v1", generatedAt, hmacs: [] },
  });

export async function openKeptAccount(url: string, key: string) {
  const db = await mysql.createConnection({
    uri: url,
    ...BRIDGE_MYSQL_INTEGER_OPTIONS,
    dateStrings: true,
    timezone: "Z",
  });
  await db.query("SET time_zone = '+00:00'");
  const hash = await suppressionHmac(KEPT_EMAIL, key);

  const seed = async () => {
    const ddl = readFileSync(
      new URL("../../../../scripts/sql/returned-payer-lift.sql", import.meta.url),
      "utf8",
    ).replace(/^--.*$/gm, "");
    await sequenceBridge(
      [
        ...ddl.split(";").filter((statement) => statement.trim()),
        "CREATE TABLE GrantSubscriptionMap (stripeSubscriptionId varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, sourceId varchar(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE)",
      ],
      (statement) => db.query(statement),
    );
    const later = new Date(Date.now() + minutes(60 * 24)).toISOString().slice(0, 19);
    const rows: [table: string, row: Record<string, string | number | null>][] = [
      ["User", { id: KEPT_ID, email: KEPT_EMAIL, fields: '{"legacyRailsUserId":"20"}' }],
      ["User", { id: SPARE_ID, email: SPARE_EMAIL, fields: '{"legacyRailsUserId":"10"}' }],
      ["ErasureSuppression", { hmac: hash, source: "synthetic" }],
      // Everything the spare left behind. The first three also carry the address.
      ["Invite", { id: "spare-invite", inviteEmail: KEPT_EMAIL, invitedById: "synthetic-owner" }],
      [
        "Invite",
        {
          id: "spare-accepted",
          inviteEmail: KEPT_EMAIL,
          acceptedEmail: KEPT_EMAIL,
          inviteState: "COMPLETED",
          userId: SPARE_ID,
        },
      ],
      [
        "NativeSignupIntent",
        {
          identityHmac: hash,
          intentId: "00000000-0000-4000-8000-000000000010",
          email: KEPT_EMAIL,
          state: "fulfilled",
          userId: SPARE_ID,
          expiresAt: later,
        },
      ],
      [
        "Purchase",
        { id: "spare-purchase", userId: SPARE_ID, totalAmount: 100, productId: "synthetic" },
      ],
      ["PurchaseUserTransfer", { id: "t", purchaseId: "spare-purchase", sourceUserId: SPARE_ID }],
      [
        "ContentResource",
        { id: "spare-note", type: "note", createdById: SPARE_ID, fields: '{"body":"private"}' },
      ],
      ["ResourceProgress", { userId: SPARE_ID, resourceId: "synthetic-lesson" }],
      ["Profile", { id: "spare-profile", userId: SPARE_ID, type: "contact", fields: "{}" }],
      [
        "Account",
        {
          userId: SPARE_ID,
          type: "oauth",
          provider: "github",
          providerAccountId: "10",
        },
      ],
      [
        "Entitlement",
        {
          id: "spare-entitlement",
          entitlementType: "egghead_playlist_access",
          userId: SPARE_ID,
          sourceType: "synthetic",
          sourceId: "spare",
        },
      ],
      // Both said no to mail.
      ...[SPARE_ID, KEPT_ID].map((userId): [string, Record<string, string | number | null>] => [
        "CommunicationPreference",
        {
          id: `preference-${userId}`.slice(0, 60),
          userId,
          channelId: "email",
          preferenceTypeId: "newsletter",
          active: 0,
          optOutAt: "2026-01-01 00:00:00",
        },
      ]),
      ["Organization", { id: ids.org("7001"), name: "Synthetic" }],
      [
        "OrganizationMembership",
        {
          id: ids.membership("8020"),
          organizationId: ids.org("7001"),
          userId: KEPT_ID,
          invitedById: KEPT_ID,
          role: "member",
          fields: JSON.stringify({
            legacyRailsUserId: "20",
            legacyRailsAccountId: "7001",
            hasAccountMemberRole: true,
          }),
        },
      ],
    ];
    await sequenceBridge(rows, ([table, row]) =>
      db.query("INSERT INTO ?? SET ?", [`egghead_${table}`, row]),
    );
  };

  /** Every row of every table, so a change nobody thought of still shows. */
  const everything = async () => {
    const tables = await bridgeRows(
      db,
      "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME",
    );
    const dumps = await sequenceBridge(tables, async ({ name }) => {
      const table = String(name);
      const all = await bridgeRows(db, `SELECT * FROM \`${table}\``);
      return [
        table.replace("egghead_", ""),
        all.map((row) => JSON.stringify(row)).toSorted(),
      ] as const;
    });
    return new Map(dumps);
  };

  const lift = async () => {
    const start = Date.now();
    const at = (offset: number) => new Date(start + offset).toISOString();
    const erased = at(-minutes(60 * 24 * 30));
    const proof = (capturedAt: string, challenge: string) =>
      returnedProofSchema.parse({
        format: "egghead-returned-payer-proof/v2",
        optOutsWithoutHash: 0,
        capturedAt,
        challenge,
        complete: true,
        coverage: ["users", "mailkick_opt_outs", "contacts", "oauth", "email_change_requests"],
        subjects: [
          {
            hmac: hash,
            paid: true,
            oauthOnly: false,
            liveUsers: [
              {
                railsUserId: "20",
                identityHmac: hash,
                createdAt: "2024-01-01T00:00:00.000Z",
                scrubbed: false,
                banned: false,
                plainAddress: true,
                lastActiveAt: at(-minutes(60)),
                addressRequestedAt: [],
              },
            ],
            bindings: [
              {
                optOutId: "100",
                kind: "User",
                ownerUserId: "10",
                owner: { railsUserId: "10", scrubbed: true, updatedAt: erased },
                createdAt: at(-minutes(60 * 24 * 30) - 1000),
                replacement: "own",
              },
            ],
          },
        ],
      });
    const planned = await planReturnedLifts({
      proof: proof(at(-3000), "plan"),
      snapshot: await readLiftSnapshot(db, [hash]),
      target: TARGET,
      key,
      now: start - 2000,
      payersOnly: true,
      approved: {
        format: "egghead-returned-payer-approved/v1",
        accounts: [{ userId: KEPT_ID, caseRef: null }],
      },
      deletionRequests: deletions(at(-3000)),
    });
    return applyReturnedLifts({
      plan: planned.plan,
      hash: planned.hash,
      target: TARGET,
      key,
      store: returnedLiftMysqlStore(db),
      now: Date.now,
      loadProof: async (challenge) => proof(at(-1000), challenge),
      loadDeletionRequests: async () => deletions(at(-1000)),
    });
  };

  /** The real access bridge, from an export that still has the spare's purchase. */
  const bridge = async () => {
    const now = Date.now();
    const exportedAt = new Date(now).toISOString();
    const lines = [
      railsUser("20", KEPT_EMAIL),
      railsUser("10", SPARE_EMAIL),
      { kind: "basic_grant", railsUserId: "10" },
      {
        kind: "purchase",
        railsSellablePurchaseId: "5010",
        railsUserId: "10",
        railsApplicationId: "10",
        sellableType: "Playlist",
        sellableId: "1",
        purchaseState: "completed",
        bulk: false,
        restrictedToCountry: null,
        expiresAt: null,
        createdAt: "2025-01-01T00:00:00Z",
      },
      {
        kind: "subscription",
        railsAccountSubscriptionId: "9001",
        railsAccountId: "7001",
        accountName: "Synthetic",
        accountSlug: null,
        accountGuid: null,
        status: "active",
        quantity: 1,
        currentPeriodStart: "2026-11-01T00:00:00Z",
        currentPeriodEnd: `${new Date(now + minutes(60 * 24 * 30)).toISOString().slice(0, 19)}Z`,
        cancelAtPeriodEnd: false,
        createdAt: null,
        stripeCustomerIdPresent: true,
        stripeSubscriptionIdPresent: true,
        members: [
          {
            railsAccountUserId: "8020",
            railsUserId: "20",
            hasMemberRole: true,
            hasOwnerRole: false,
            createdAt: null,
          },
        ],
      },
      {
        kind: "manifest",
        format: "egghead-rails-access-export/v3",
        exportedAt,
        counts: {
          user: 2,
          basic_grant: 1,
          subscription: 1,
          role_grant: 0,
          purchase: 1,
          pro_holder: 0,
          backing_grant: 0,
        },
      },
    ];
    const rails = parseRailsAccessExport(lines.map((line) => JSON.stringify(line)).join("\n"));
    const canary = "erased-wiring@example.test";
    const envelope = { generatedAt: exportedAt, hmacs: [] };
    const inputs = {
      key,
      now,
      maxAgeMs: 7_200_000,
      pending: {
        format: "egghead-bridge-pending/v1" as const,
        coverage: ["queues", "scheduled", "retry", "dead"] as [
          "queues",
          "scheduled",
          "retry",
          "dead",
        ],
        ...envelope,
      },
      open: { format: "egghead-bridge-open/v1" as const, ...envelope },
      exhausted: { capturedAt: exportedAt, pairs: [] },
      canaries: [{ email: canary, hmac: await suppressionHmac(canary, key) }],
    };
    const plan = await buildBridgePlan({
      rails,
      snapshot: await readBridgeSnapshot(db, false),
      inputs,
      target: TARGET,
    });
    const applied = await applyBridgePlan({
      plan,
      rails,
      target: TARGET,
      store: bridgeMysqlStore(db, false),
      loadInputs: async () => inputs,
      apply: true,
    });
    return { subjects: plan.ops.map((op) => op.subject.railsUserId), written: applied.written };
  };

  return { seed, everything, lift, bridge, close: () => db.end() };
}
