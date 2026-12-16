// Team handover writer (S5 review r1 R6): its own exact-match allowlist, and the
// production membership writer never gains its statements. Every mutation it
// may send names explicit ids; none updates or deletes by a predicate.
import { expect, it } from "vitest";
import { HANDOVER_ID_LIST_LIMIT } from "../../src/subscriptions/handover-adoption";
import { HANDOVER_STATEMENTS, HANDOVER_WRITER } from "../../src/subscriptions/handover-statements";
import { membershipQuery } from "../../src/subscriptions/writer-connection";
import { allowedMembershipStatement } from "../../src/subscriptions/writer-statements";

const mutations = HANDOVER_STATEMENTS.filter((sql) => /^(update|delete) /i.test(sql));
const handoverOnly = [
  "SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ? FOR UPDATE",
  ...mutations.filter((sql) => sql.includes("hasAccountMemberRole")),
  "update `egghead_Entitlement` set `expiresAt` = ?, `updatedAt` = ?, `deletedAt` = ? where `egghead_Entitlement`.`id` in (?)",
  "update `egghead_Subscription` set `organizationId` = ?, `status` = ?, `fields` = ? where `egghead_Subscription`.`id` = ?",
];
// Production persist's statements that the handover must never carry.
const predicateUpdates = [
  "update `egghead_Entitlement` set `expiresAt` = ?, `updatedAt` = ?, `deletedAt` = ? where (`egghead_Entitlement`.`sourceId` = ? and `egghead_Entitlement`.`sourceType` = ? and `egghead_Entitlement`.`deletedAt` is null)",
  "delete from `egghead_OrganizationMembership` where `egghead_OrganizationMembership`.`id` in (?)",
  "update `egghead_Entitlement` set `updatedAt` = ?, `deletedAt` = ? where (`egghead_Entitlement`.`sourceId` = ? and `egghead_Entitlement`.`sourceType` = ? and `egghead_Entitlement`.`deletedAt` is null)",
  "update `egghead_OrganizationMembership` set `fields` = ? where `egghead_OrganizationMembership`.`organizationId` = ?",
];

it("every handover mutation names explicit ids and no delete exists", () => {
  expect(mutations.length).toBeGreaterThan(0);
  for (const sql of mutations) {
    expect(sql.startsWith("update ")).toBe(true);
    const where = sql.slice(sql.indexOf(" where ") + 7);
    expect(where).toMatch(/^`egghead_\w+`\.`id` (in \(\?\)|= \?)$/);
  }
});

it.each(HANDOVER_STATEMENTS)("the handover writer accepts its own statement %s", (sql) =>
  expect(HANDOVER_WRITER.statement(sql)).toBe(true),
);

it.each(handoverOnly)("the production writer never gains %s", (sql) => {
  expect(HANDOVER_STATEMENTS).toContain(sql);
  expect(allowedMembershipStatement(sql)).toBe(false);
});

it.each(predicateUpdates)("the handover writer refuses the predicate statement %s", (sql) => {
  expect(HANDOVER_WRITER.statement(sql)).toBe(false);
  const values = Array.from({ length: sql.split("?").length - 1 }, () => "x");
  expect(() => membershipQuery(sql, values, HANDOVER_WRITER)).toThrow(
    "Statement outside the membership writer",
  );
});

// r2 N1: the planner holds (roster_too_large) at exactly the cap the writer enforces.
it("the handover writer takes HANDOVER_ID_LIST_LIMIT ids per list and refuses one more", () => {
  const close =
    "update `egghead_Entitlement` set `updatedAt` = ?, `deletedAt` = ? where `egghead_Entitlement`.`id` in (?)";
  expect(
    HANDOVER_WRITER.statement(
      close.replace("(?)", `(${Array(HANDOVER_ID_LIST_LIMIT).fill("?").join(", ")})`),
    ),
  ).toBe(true);
  expect(
    HANDOVER_WRITER.statement(
      close.replace(
        "(?)",
        `(${Array(HANDOVER_ID_LIST_LIMIT + 1)
          .fill("?")
          .join(", ")})`,
      ),
    ),
  ).toBe(false);
  expect(HANDOVER_WRITER.statement(`${close} or true`)).toBe(false);
});
