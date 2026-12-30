// People who belong to an organization our Rails import made. Native fixture
// only; never consumes a DATABASE_URL.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { z } from "zod";
import type { Row, Snapshot } from "./erasure-cb-model";
import { importedOrganizations } from "./erasure-cb-organization";
import type { CliDependencies } from "./erasure-cb-pass";
import { sequence } from "./erasure-cb-sequence";
import { queryRows } from "./erasure-cb-store";
import { emit, fixture, http, runCli } from "./fixtures/erasure-cb/cli-fixture";
import { count, usersNamed, type Fixture } from "./fixtures/erasure-cb/writers";

const RAILS_ID = "17";
const ACCOUNT_ID = "9001";
const ORG = "org_rails_account_9001";
const orgFields = {
  source: "rails_account_subscription",
  legacyRailsAccountId: ACCOUNT_ID,
  legacyRailsAccountGuid: "synthetic-guid",
  stripeCustomerIdPresent: true,
};
const seatFields = (railsUserId: string, owner: boolean) => ({
  source: "rails_account_user",
  legacyRailsAccountUserId: `seat-${railsUserId}`,
  legacyRailsAccountId: ACCOUNT_ID,
  legacyRailsUserId: railsUserId,
  hasAccountMemberRole: true,
  hasAccountOwnerRole: owner,
});

/** What `pnpm old-team:member` writes for somebody who was never on the team. */
const ourSeat = (railsUserId: string | null) => ({
  source: "old_team_member",
  legacyRailsAccountId: ACCOUNT_ID,
  ...(railsUserId === null ? {} : { legacyRailsUserId: railsUserId }),
  hasAccountMemberRole: true,
  hasAccountOwnerRole: false,
  oldTeamChange: { state: "added" },
});

async function seat(f: Fixture, userId: string, railsUserId: string, role: "owner" | "member") {
  await f.db.execute(
    "INSERT INTO egghead_OrganizationMembership (id,organizationId,userId,invitedById,role,fields,createdAt) VALUES (?,?,?,?,?,?,'2021-01-01 00:00:00')",
    [
      `seat_${userId}`,
      ORG,
      userId,
      userId,
      role,
      JSON.stringify(seatFields(railsUserId, role === "owner")),
    ],
  );
}
async function grant(
  f: Fixture,
  input: { id: string; userId: string | null; membership?: string; ends: "past" | "deleted" },
) {
  await f.db.execute(
    "INSERT INTO egghead_Entitlement (id,entitlementType,userId,organizationId,organizationMembershipId,sourceType,sourceId,expiresAt,deletedAt,metadata) VALUES (?,'egghead_all_access_subscription',?,?,?,'rails_account_subscription','77',?,?,'{}')",
    [
      input.id,
      input.userId,
      ORG,
      input.membership ?? null,
      input.ends === "past" ? "2024-11-17 00:00:00" : "2030-01-01 00:00:00",
      input.ends === "deleted" ? "2026-04-08 00:00:00" : null,
    ],
  );
}
async function importedAccount(f: Fixture, role: "owner" | "member") {
  await f.db.execute("UPDATE egghead_User SET fields=? WHERE id='target'", [
    JSON.stringify({ source: "rails_access_delta", legacyRailsUserId: RAILS_ID }),
  ]);
  await f.db.execute(
    "INSERT INTO egghead_Organization (id,name,fields,createdAt) VALUES (?,'Synthetic Person',?,'2021-01-01 00:00:00')",
    [ORG, JSON.stringify(orgFields)],
  );
  await seat(f, "target", RAILS_ID, role);
}
/** The Rails account's name is often its owner's, so nothing else may keep it. */
const organizationRow = async (f: Fixture) =>
  (await queryRows(f.db, "SELECT * FROM egghead_Organization WHERE id=?", [ORG]))[0];
const memberRows = (f: Fixture) =>
  queryRows(
    f.db,
    "SELECT * FROM egghead_OrganizationMembership WHERE userId<>'target' ORDER BY id",
  );
const grantRows = (f: Fixture) =>
  queryRows(
    f.db,
    "SELECT * FROM egghead_Entitlement WHERE userId IS NULL OR userId<>'target' ORDER BY id",
  );
const blockers = async (f: Fixture) =>
  z
    .object({ targets: z.array(z.object({ group: z.string(), blockers: z.array(z.string()) })) })
    .parse(JSON.parse(await readFile(f.out, "utf8"))).targets[0];
const apply = async (f: Fixture, deps: CliDependencies = {}) =>
  runCli((await f.applyArgs()).argv, f.env, { http, emit, ...deps });

void test("alone in an imported organization with an ended plan: the membership goes and the name is cleared", async () =>
  fixture(async (f) => {
    await importedAccount(f, "owner");
    await grant(f, { id: "org-grant", userId: null, ends: "past" });
    await grant(f, { id: "seat-grant", userId: "target", membership: "seat_target", ends: "past" });
    // An old grant on the person, with no end and no plan behind it, isn't a payment.
    await f.db.execute(
      "INSERT INTO egghead_Entitlement (id,entitlementType,userId,sourceType,sourceId,metadata) VALUES ('legacy-grant','egghead_all_access_subscription','target','rails_legacy_subscription','5','{}')",
    );
    await f.dry();
    assert.equal(await apply(f), 0);
    assert.equal(await usersNamed(f, "target"), 0);
    const organization = await organizationRow(f);
    assert.equal(organization?.["name"], "erased");
    assert.deepEqual(JSON.parse(z.string().parse(organization?.["fields"])), {});
    assert.equal(await count(f, "SELECT COUNT(*) AS n FROM egghead_OrganizationMembership"), 0);
    assert.deepEqual(
      (await queryRows(f.db, "SELECT id FROM egghead_Entitlement")).map((row) => row["id"]),
      ["org-grant"],
    );
  }));

void test("in someone else's organization: only this person's membership goes, and the seven others stay as they are", async () =>
  fixture(async (f) => {
    await importedAccount(f, "member");
    await sequence([0, 1, 2, 3, 4, 5, 6], async (index) => {
      const userId = `other${index}`;
      await f.db.execute(
        "INSERT INTO egghead_User (id,email,createdAt) VALUES (?,?,'2020-01-01 00:00:00')",
        [userId, `${userId}@example.invalid`],
      );
      await seat(f, userId, String(100 + index), index === 0 ? "owner" : "member");
      await grant(f, {
        id: `grant_${userId}`,
        userId,
        membership: `seat_${userId}`,
        ends: "deleted",
      });
    });
    await grant(f, { id: "org-grant", userId: null, ends: "deleted" });
    await grant(f, {
      id: "seat-grant",
      userId: "target",
      membership: "seat_target",
      ends: "deleted",
    });
    const before = [await organizationRow(f), await memberRows(f), await grantRows(f)];
    assert.equal((await memberRows(f)).length, 7);
    await f.dry();
    assert.equal(await apply(f), 0);
    assert.equal(await usersNamed(f, "target"), 0);
    assert.equal(
      await count(
        f,
        "SELECT COUNT(*) AS n FROM egghead_OrganizationMembership WHERE userId='target'",
      ),
      0,
    );
    assert.equal(
      await count(f, "SELECT COUNT(*) AS n FROM egghead_Entitlement WHERE userId='target'"),
      0,
    );
    assert.deepEqual([await organizationRow(f), await memberRows(f), await grantRows(f)], before);
  }));

void test("somebody we put on an old team ourselves leaves it, with or without a Rails account", async () => {
  await sequence([null, RAILS_ID], async (railsUserId) =>
    fixture(async (f) => {
      await importedAccount(f, "member");
      await seat(f, "someone", "18", "owner");
      await grant(f, { id: "org-grant", userId: null, ends: "past" });
      await f.db.execute("UPDATE egghead_Entitlement SET expiresAt=NULL WHERE id='org-grant'");
      if (railsUserId === null)
        await f.db.execute("UPDATE egghead_User SET fields='{}' WHERE id='target'");
      await f.db.execute(
        "UPDATE egghead_OrganizationMembership SET fields=? WHERE id='seat_target'",
        [JSON.stringify(ourSeat(railsUserId))],
      );
      const before = [await organizationRow(f), await memberRows(f), await grantRows(f)];
      await f.dry();
      assert.equal(await apply(f), 0);
      assert.equal(await usersNamed(f, "target"), 0);
      assert.equal(await count(f, "SELECT COUNT(*) AS n FROM egghead_OrganizationMembership"), 1);
      assert.deepEqual([await organizationRow(f), await memberRows(f), await grantRows(f)], before);
    }),
  );
});

void test("an owner with other people in the organization is held", async () =>
  fixture(async (f) => {
    await importedAccount(f, "owner");
    await seat(f, "someone", "18", "member");
    assert.equal(await runCli([...f.args, "--out", f.out], f.env, { http, emit }), 3);
    const target = await blockers(f);
    assert.equal(target?.group, "held: unresolved coverage");
    assert.ok(target?.blockers.includes("NON_PERSONAL_ORGANIZATION"));
  }));

void test("an owner only by the role table, and somebody else's row that names this person, are held", async () => {
  const asMember = async (f: Fixture) => {
    await importedAccount(f, "member");
    await seat(f, "someone", "18", "owner");
  };
  const held = async (f: Fixture) => {
    assert.equal(await runCli([...f.args, "--out", f.out], f.env, { http, emit }), 3);
    assert.ok((await blockers(f))?.blockers.includes("NON_PERSONAL_ORGANIZATION"));
  };
  await fixture(async (f) => {
    await asMember(f);
    await f.db.execute(
      "INSERT INTO egghead_OrganizationMembershipRole (organizationMembershipId,roleId,active,createdAt,updatedAt) VALUES ('seat_target','role-owner',1,'2021-01-01 00:00:00','2021-01-01 00:00:00')",
    );
    await held(f);
  });
  await fixture(async (f) => {
    await asMember(f);
    await f.db.execute(
      "UPDATE egghead_OrganizationMembership SET personalOrganizationUserId='target' WHERE id='seat_someone'",
    );
    await held(f);
  });
});

// The pass read an organization with one member. Someone joining makes it theirs too.
for (const moment of ["before the pass locks the person", "just before COMMIT"] as const)
  void test(`someone joins the organization ${moment}: held, and nothing about it changes`, async () =>
    fixture(async (f) => {
      await importedAccount(f, "owner");
      await f.dry();
      const before = await organizationRow(f);
      const deps: CliDependencies =
        moment === "just before COMMIT"
          ? {
              beforeRead: async (phase) => {
                if (phase === "commit-check") await seat(f, "someone", "18", "member");
              },
            }
          : { beforeTransaction: () => seat(f, "someone", "18", "member") };
      assert.equal(await apply(f, deps), 2);
      assert.equal(await usersNamed(f, "target"), 1);
      assert.deepEqual(await organizationRow(f), before);
      assert.equal(await count(f, "SELECT COUNT(*) AS n FROM egghead_OrganizationMembership"), 2);
      const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
      assert.match(
        journal,
        moment === "just before COMMIT" ? /ROWS_CHANGED_BEFORE_COMMIT/ : /PER_USER_DELETE_DRIFT/,
      );
    }));

void test("only the import's own marks, with nothing hanging on it, let someone leave", () => {
  const asOf = Date.parse("2026-12-25T00:00:00Z");
  const own = {
    id: "seat",
    organizationId: ORG,
    userId: "target",
    invitedById: "target",
    role: "owner",
    personalOrganizationUserId: null,
  };
  const other = { ...own, id: "other", userId: "someone", invitedById: "someone", role: "member" };
  const look = (change: {
    organization?: Row;
    seat?: Row;
    marks?: Record<string, unknown>;
    others?: Row[];
    rows?: Snapshot;
    railsUserId?: string | null;
  }) =>
    importedOrganizations({
      id: "target",
      railsUserId: change.railsUserId === undefined ? RAILS_ID : change.railsUserId,
      asOf,
      snapshot: {
        egghead_Organization: [
          {
            id: ORG,
            fields: JSON.stringify(orgFields),
            personalOrganizationUserId: null,
            ...change.organization,
          },
        ],
        egghead_OrganizationMembership: [
          {
            ...own,
            fields: JSON.stringify({ ...seatFields(RAILS_ID, true), ...change.marks }),
            ...change.seat,
          },
          ...(change.others ?? []),
        ],
        ...change.rows,
      },
    }).get(ORG);
  const member = { seat: { role: "member" }, marks: { hasAccountOwnerRole: false } };
  const linked = { id: "row", organizationId: ORG, userId: null };
  const openGrant = { ...linked, deletedAt: null, expiresAt: null };

  assert.equal(look({}), "alone");
  assert.equal(look({ marks: { source: "rails_scoped_account_role" } }), "alone");
  assert.equal(look({ ...member, others: [other] }), "shared");
  // A grant of someone else's in a shared organization is none of this person's business.
  assert.equal(
    look({
      ...member,
      others: [other],
      rows: { egghead_Entitlement: [{ ...openGrant, userId: "someone" }] },
    }),
    "shared",
  );
  // Nor is somebody else's separate role.
  assert.equal(
    look({
      ...member,
      seat: { role: "user" },
      others: [other],
      rows: {
        egghead_OrganizationMembershipRole: [
          { organizationMembershipId: "other", organizationId: ORG, roleId: "role-owner" },
        ],
      },
    }),
    "shared",
  );
  const ours = (railsUserId: string | null, change = {}) => ({
    seat: { role: "member", fields: JSON.stringify({ ...ourSeat(railsUserId), ...change }) },
    others: [other],
  });
  assert.equal(look({ ...ours(null), railsUserId: null }), "shared");
  assert.equal(look(ours(null)), "shared");
  assert.equal(look(ours(RAILS_ID)), "shared");
  const held: [string, Parameters<typeof look>[0]][] = [
    ["our seat for another Rails id", ours("18")],
    ["our seat for a Rails id, on an account without one", { ...ours("18"), railsUserId: null }],
    ["our seat for another account", ours(null, { legacyRailsAccountId: "9002" })],
    ["our seat with an owner mark", ours(null, { hasAccountOwnerRole: true })],
    ["no Rails id", { railsUserId: null }],
    ["another Rails id on the membership", { marks: { legacyRailsUserId: "18" } }],
    ["another account id on the membership", { marks: { legacyRailsAccountId: "9002" } }],
    ["a membership we didn't import", { marks: { source: "invite" } }],
    ["an organization we didn't import", { organization: { fields: "{}" } }],
    ["a personal organization", { organization: { personalOrganizationUserId: "someone" } }],
    ["an owner with others", { others: [other] }],
    ["an owner by the import's mark", { seat: { role: "member" }, others: [other] }],
    ...[undefined, null, "true", "false", 0].map((mark): [string, Parameters<typeof look>[0]] => [
      `an owner mark of ${JSON.stringify(mark)}`,
      { ...member, marks: { hasAccountOwnerRole: mark }, others: [other] },
    ]),
    ...[undefined, null, "", "owner", "Owner", "admin"].map(
      (role): [string, Parameters<typeof look>[0]] => [
        `a role of ${JSON.stringify(role)}`,
        { ...member, seat: { role: role ?? null }, others: [other] },
      ],
    ),
    [
      "a role in the role table only",
      {
        ...member,
        others: [other],
        rows: {
          egghead_OrganizationMembershipRole: [
            { organizationMembershipId: "seat", organizationId: ORG, roleId: "role-owner" },
          ],
        },
      },
    ],
    ...[null, "someone"].flatMap((userId): [string, Parameters<typeof look>[0]][] => {
      const rows = {
        egghead_Entitlement: [{ ...openGrant, userId, organizationMembershipId: "seat" }],
      };
      const elsewhere = {
        egghead_Entitlement: [
          { ...openGrant, userId, organizationId: null, organizationMembershipId: "seat" },
        ],
      };
      return [
        [`an open seat that names ${userId}`, { ...member, others: [other], rows }],
        [`an open seat without an organization that names ${userId}`, { rows: elsewhere }],
      ];
    }),
    ["someone this person invited", { ...member, others: [{ ...other, invitedById: "target" }] }],
    ["two memberships", { others: [{ ...own, id: "second", fields: "{}" }] }],
    ["an open grant", { rows: { egghead_Entitlement: [openGrant] } }],
    [
      "a grant with time left",
      { rows: { egghead_Entitlement: [{ ...openGrant, expiresAt: "2027-01-01 00:00:00" }] } },
    ],
    [
      "this person's own open seat in a shared one",
      {
        ...member,
        others: [other],
        rows: { egghead_Entitlement: [{ ...openGrant, userId: "target" }] },
      },
    ],
    ...[
      "Subscription",
      "MerchantSubscription",
      "Purchase",
      "MerchantCustomer",
      "MerchantCharge",
    ].map((table): [string, Parameters<typeof look>[0]] => [
      table,
      { rows: { [`egghead_${table}`]: [linked] } },
    ]),
  ];
  for (const [name, change] of held) assert.equal(look(change), undefined, name);
});
