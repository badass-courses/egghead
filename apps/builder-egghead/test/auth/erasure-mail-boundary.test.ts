import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createElement } from "react";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { createVerificationUrl } from "@coursebuilder/email/send-server-email";

const ledger = vi.hoisted(() => ({
  digest: "",
  reads: 0,
  sql: 0,
  resolved: "",
  tokenWrites: 0,
  sends: 0,
}));
vi.mock("@coursebuilder/utils/send-an-email", () => ({
  sendAnEmail: async () => {
    ledger.sends++;
    return { MessageID: "synthetic" };
  },
}));
// Only the external PlanetScale wire is replaced. Real Drizzle, SDK adapter
// construction and the application recipient predicates remain in the path.
vi.mock("@planetscale/database", () => ({
  Client: class {
    async execute(sql: string, params: readonly unknown[] = []) {
      ledger.sql++;
      if (sql.startsWith("insert into `egghead_VerificationToken`")) {
        ledger.tokenWrites++;
        return { rows: [], rowsAffected: 1, insertId: "0" };
      }
      if (sql.includes("from `egghead_VerificationToken`")) return { rows: [] };
      if (sql.includes("from `egghead_User`")) {
        const row = {
          id: "synthetic-builder-user",
          email: ledger.resolved,
          name: "Synthetic",
          role: "user",
          fields: "{}",
          image: null,
          emailVerified: null,
          createdAt: "2026-12-01 00:00:00",
        };
        return {
          rows: [
            sql
              .slice(7, sql.indexOf(" from "))
              .split(", ")
              .map((column) => {
                const name = [...column.matchAll(/`([^`]+)`/g)].at(-1)?.[1];
                const value: unknown = name ? Reflect.get(row, name) : null;
                return value ?? null;
              }),
          ],
        };
      }
      if (!sql.includes("from `egghead_ErasureSuppression`"))
        throw new Error(`Unexpected synthetic ledger SQL: ${sql}`);
      ledger.reads++;
      const activeOnly = /`liftedAt`\s+is\s+null/i.test(sql);
      return {
        rows:
          !activeOnly && params.includes(ledger.digest)
            ? [[ledger.digest]]
            : [],
      };
    }
  },
}));

const KEY = "synthetic-builder-mail-key";
const recipient = "lifted-builder-mail@example.test";
beforeAll(async () => {
  const required = [
    "OPENAI_API_KEY",
    "OPENAI_MODEL_ID",
    "INNGEST_EVENT_KEY",
    "INNGEST_SIGNING_KEY",
    "INNGEST_APP_NAME",
    "MUX_SECRET_KEY",
    "MUX_ACCESS_TOKEN_ID",
    "UPSTASH_REDIS_REST_URL",
    "UPSTASH_REDIS_REST_TOKEN",
    "DEEPGRAM_API_KEY",
    "UPLOADTHING_URL",
    "POSTMARK_API_KEY",
    "POSTMARK_WEBHOOK_SECRET",
    "STRIPE_WEBHOOK_SECRET",
    "NEXT_PUBLIC_APP_NAME",
    "NEXT_PUBLIC_PARTYKIT_ROOM_NAME",
    "NEXT_PUBLIC_PARTY_KIT_URL",
    "NEXT_PUBLIC_URL",
    "NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME",
    "NEXT_PUBLIC_CLOUDINARY_UPLOAD_PRESET",
    "NEXT_PUBLIC_SUPPORT_EMAIL",
    "NEXT_PUBLIC_SUPPORT_PHYSICAL_ADDRESS",
    "NEXT_PUBLIC_SITE_TITLE",
  ];
  for (const key of required) vi.stubEnv(key, "synthetic");
  vi.stubEnv("NEXT_PUBLIC_APP_NAME", "egghead");
  vi.stubEnv("STRIPE_SECRET_TOKEN", "sk_test_synthetic");
  vi.stubEnv("COURSEBUILDER_URL", "https://builder.example.test");
  vi.stubEnv("NEXTAUTH_URL", "https://builder.example.test");
  vi.stubEnv(
    "DATABASE_URL",
    "mysql://root:synthetic@127.0.0.1:3307/builder_mail_test",
  );
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", KEY);
  ledger.digest = await suppressionHmac(recipient, KEY);
});
afterAll(() => vi.unstubAllEnvs());

it("builder generic mail refuses a lifted tombstone while the named access predicate preserves the lift", async () => {
  const { isSuppressedRecipient, isSuppressedAccountAccess } =
    await import("@/coursebuilder/erasure-suppression");
  expect(await isSuppressedRecipient(recipient)).toBe(true);
  expect(await isSuppressedAccountAccess(recipient)).toBe(false);
  expect(ledger.reads).toBe(2);
});

it("the builder generic SDK checks the resolved NFC identity before token persistence", async () => {
  const { courseBuilderAdapter } = await import("@/db");
  ledger.resolved = "résumé@example.test";
  ledger.digest = await suppressionHmac(ledger.resolved, KEY);
  const alias = "re\u0301sume\u0301@example.test";
  expect(await courseBuilderAdapter.getUserByEmail?.(alias)).toMatchObject({
    email: ledger.resolved,
  });
  await expect(
    createVerificationUrl({
      email: alias,
      adapter: courseBuilderAdapter,
      emailProvider: {
        id: "fixture",
        type: "email",
        generateVerificationToken: async () => "synthetic-fixed-token",
      },
      authOptions: { secret: "synthetic-auth-secret" },
      baseUrl: "https://builder.example.test",
    }),
  ).rejects.toThrow("erasure_suppression: verification refused");
  expect(ledger.tokenWrites).toBe(0);
});

it("the durable generic send re-reads suppression before each external SDK delivery", async () => {
  const { sendAnEmail } = await import("@/coursebuilder/send-email");
  const input = {
    Component: () => createElement("span"),
    componentProps: {},
    To: recipient,
    From: "fixture@example.test",
    ReplyTo: "fixture@example.test",
    Subject: "Synthetic",
    type: "transactional" as const,
  };
  ledger.digest = "not-a-listed-hmac";
  await sendAnEmail(input);
  expect(ledger.sends).toBe(1);
  ledger.digest = await suppressionHmac(recipient, KEY);
  expect(await sendAnEmail(input)).toEqual({ status: "erased" });
  expect(ledger.sends).toBe(1);
});

it("builder missing-key refusal never reaches SQL or the external sender", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  const reads = ledger.reads;
  const sends = ledger.sends;
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { sendAnEmail } = await import("@/coursebuilder/send-email");
    expect(
      await sendAnEmail({
        Component: () => createElement("span"),
        componentProps: {},
        To: recipient,
        From: "fixture@example.test",
        Subject: "Synthetic",
        type: "transactional",
      }),
    ).toEqual({ status: "erased" });
    expect(ledger.reads).toBe(reads);
    expect(ledger.sends).toBe(sends);
    expect(warning.mock.calls).toEqual([
      ["erasure_suppression_key_missing: send_refused count=1"],
    ]);
  } finally {
    warning.mockRestore();
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", KEY);
  }
});

it("builder SDK missing-key refusal precedes every SQL statement", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  const sql = ledger.sql;
  const writes = ledger.tokenWrites;
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { courseBuilderAdapter } = await import("@/db");
    await expect(
      createVerificationUrl({
        email: recipient,
        adapter: courseBuilderAdapter,
        emailProvider: {
          id: "fixture",
          type: "email",
          generateVerificationToken: async () => "synthetic-token",
        },
        authOptions: { secret: "synthetic" },
        baseUrl: "https://builder.example.test",
      }),
    ).rejects.toThrow("verification refused");
    expect(ledger.sql).toBe(sql);
    expect(ledger.tokenWrites).toBe(writes);
    expect(warning.mock.calls).toEqual([
      ["erasure_suppression_key_missing: send_refused count=1"],
    ]);
  } finally {
    warning.mockRestore();
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", KEY);
  }
});
