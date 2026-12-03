import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  createSuppressionCheck,
  isImportIdentitySuppressed,
  isSuppressedEmail,
  normalizeSuppressionEmail,
  suppressionHmac,
  unsuppressedRows,
} from "@egghead/core/erasure-suppression";
import {
  guardEmailOperation,
  requestedEmailCandidateLookup,
  requestedEmailLookup,
} from "@egghead/core/erasure-identity";
import { guardVerificationToken } from "@egghead/core/erasure-verification";
import { createVerificationUrl } from "@coursebuilder/email/send-server-email";
import { getCourseBuilderAdapter } from "../apps/web/src/db/adapter";
import { getEggheadMysqlPool } from "../apps/web/src/db/local-docker";
import { sendEmail, sendSignInEmail } from "../apps/web/src/coursebuilder/email-delivery";
import {
  emptyProgressImportReceipt,
  importProgressBatch,
  UnmappedContentTally,
  type ProgressImportDb,
} from "../apps/web/src/progress/import";
import type { CbContentCatalog } from "../apps/web/src/progress/import-catalog";
import { parseSuppressionHashes } from "./erasure-suppression-file";
import { assertAccessSourceNotSuppressed } from "./access-delta-run";

// A keyed synthetic environment exercises the real mandatory lookup too. Close
// this process's pool so the Node test worker cannot hang after all assertions.
after(async () => {
  await getEggheadMysqlPool().end();
});

const key = "synthetic-erasure-fixture-key";
const address = "erased@example.test";
// Independent oracle matching Rails OpenSSL::HMAC.hexdigest('SHA256', key, email.strip.downcase).
// This key/address are invented, not copied from the erasure list or its live known-answer probe.
const expected = execFileSync("openssl", ["dgst", "-sha256", "-hmac", key], {
  input: address,
  encoding: "utf8",
})
  .trim()
  .split(" ")
  .at(-1);
assert.ok(expected);
const hashes = new Set([expected]);
const check = createSuppressionCheck({
  purpose: "import",
  key: () => key,
  contains: async (hmac) => hashes.has(hmac),
});

void test("degraded requested lookup uses Rails equality, not SDK contextual sigma or NFC aliasing", async () => {
  const users = [
    { id: "synthetic-sigma", email: "ΜΟΣ@example.test" },
    { id: "synthetic-final-sigma", email: "μος@example.test" },
    { id: "synthetic-nfc", email: "LÓGIN@example.test" },
    { id: "synthetic-nfd", email: "LO\u0301GIN@example.test" },
  ];
  let reads = 0;
  const existing = requestedEmailCandidateLookup(async () => {
    reads++;
    return users;
  });
  assert.equal((await existing("μοσ@example.test"))?.id, "synthetic-sigma");
  assert.equal((await existing("μος@example.test"))?.id, "synthetic-final-sigma");
  assert.equal((await existing("lógin@example.test"))?.id, "synthetic-nfc");
  assert.equal((await existing("lo\u0301gin@example.test"))?.id, "synthetic-nfd");
  assert.equal(await existing("unknown@example.test"), null);
  const before = reads;
  const keyed = requestedEmailLookup({
    keyConfigured: () => true,
    existing,
    ordinary: async () => users[2] ?? null,
  });
  assert.equal((await keyed("lo\u0301gin@example.test"))?.id, "synthetic-nfc");
  assert.equal(reads, before, "keyed lookup must retain the installed SDK contract");
  const fallback = requestedEmailLookup({
    keyConfigured: () => true,
    existing,
    ordinary: async () => null,
  });
  assert.equal((await fallback("μοσ@example.test"))?.id, "synthetic-sigma");
  const ambiguous = requestedEmailCandidateLookup(async () =>
    [users[0], { id: "synthetic-second", email: "μοσ@example.test" }].filter(
      (row): row is NonNullable<typeof row> => row !== undefined,
    ),
  );
  assert.equal(await ambiguous("ΜΟΣ@example.test"), null);
});

void test("shared import guard refuses either side and missing source evidence", async () => {
  const kept = "kept@example.test";
  await Promise.all(
    [
      [address, kept],
      [kept, address],
    ].map(async (emails) => {
      assert.equal(
        await isImportIdentitySuppressed({ identities: emails.map((email) => ({ email })), check }),
        true,
      );
    }),
  );
  assert.equal(
    await isImportIdentitySuppressed({ identities: [{ email: kept }, { email: kept }], check }),
    false,
  );
  assert.equal(
    await isImportIdentitySuppressed({
      identities: [{ hmac: expected, contains: async (hash) => hashes.has(hash) }, { email: kept }],
      check,
    }),
    true,
  );
  assert.equal(
    await isImportIdentitySuppressed({
      identities: [{ hmac: null, contains: async () => false }, { email: kept }],
      check,
    }),
    true,
  );
});
void test("normalized-empty identities are held without checking or hashing an empty address", async () => {
  await Promise.all(
    [null, "", " \t\r\n", "\0\v\f"].map(async (email) => {
      await Promise.all(
        [
          [{ email }, { email: "kept@example.test" }],
          [{ email: "kept@example.test" }, { email }],
        ].map(async (identities) => {
          const checked: string[] = [];
          assert.equal(
            await isImportIdentitySuppressed({
              identities,
              check: async (value) => {
                checked.push(value);
                return false;
              },
            }),
            true,
          );
          assert.deepEqual(checked, ["kept@example.test"]);
        }),
      );
      if (email !== null) {
        let lookedUp = false;
        const importCheck = createSuppressionCheck({
          purpose: "import",
          key: () => key,
          contains: async () => {
            lookedUp = true;
            return false;
          },
        });
        assert.equal(await importCheck(email), true);
        assert.equal(lookedUp, false);
        await assert.rejects(suppressionHmac(email, key), /identity missing/);
      }
    }),
  );
});
void test("Rails known-answer HMAC agrees with independent openssl fixture", async () => {
  assert.equal(await suppressionHmac(" \tERASED@EXAMPLE.TEST\r\n\0", key), expected);
  assert.equal(await isSuppressedEmail(address, { key, hashes }), true);
  assert.equal(await isSuppressedEmail("other@example.test", { key, hashes }), false);
});
void test("Ruby strip does not remove NBSP/BOM; downcase is not contextual", () => {
  assert.equal(normalizeSuppressionEmail("\0 \tABC@EXAMPLE.TEST\v\f\r\n"), "abc@example.test");
  assert.equal(normalizeSuppressionEmail("\u00a0ABC\u00a0"), "\u00a0abc\u00a0");
  assert.equal(normalizeSuppressionEmail("\ufeffABC\ufeff"), "\ufeffabc\ufeff");
  assert.equal(normalizeSuppressionEmail("ΟΣ"), "οσ");
});
void test("import filter skips suppressed addresses", async () => {
  assert.deepEqual(
    await unsuppressedRows(
      [
        { email: address, id: 1 },
        { email: "kept@example.test", id: 2 },
      ],
      check,
    ),
    [{ email: "kept@example.test", id: 2 }],
  );
});
void test("access preflight leaves null or blank held sources alone but refuses a suppressed source", async () => {
  await assertAccessSourceNotSuppressed({
    emails: [null, "", " \t\r\n", "kept@example.test"],
    check: async (email) => {
      assert.ok(normalizeSuppressionEmail(email).length > 0, "held sources must not be hashed");
      return check(email);
    },
  });
  await assert.rejects(
    assertAccessSourceNotSuppressed({ emails: [null, "", address], check }),
    /Erasure suppression/,
  );
  const missingKey = createSuppressionCheck({
    purpose: "import",
    key: () => undefined,
    contains: async () => {
      throw new Error("must not read");
    },
  });
  await assert.rejects(
    assertAccessSourceNotSuppressed({ emails: ["kept@example.test"], check: missingKey }),
    /key missing/,
  );
});
void test("access preflight checks NBSP and BOM identities that Ruby strip preserves", async () => {
  await Promise.all(
    ["\u00a0", "\ufeff"].map(async (email) => {
      const checked: string[] = [];
      await assert.rejects(
        assertAccessSourceNotSuppressed({
          emails: [email],
          check: async (value) => {
            checked.push(value);
            return true;
          },
        }),
        /Erasure suppression/,
      );
      assert.deepEqual(checked, [email]);
    }),
  );
});
void test("auth, validation and deletion log payloads carry only the keyed suppression hash", async () => {
  const { createEmailSafeLogger, emailLogFields } =
    await import("@egghead/core/erasure-suppression");
  const captured: unknown[][] = [];
  const sink = (...values: unknown[]) => {
    captured.push(values);
  };
  const logger = createEmailSafeLogger(() => key, { error: sink, warn: sink, debug: sink });
  const email = "private-log-fixture@example.test";
  await logger.error("auth_error", new Error(`invalid ${email}`));
  await logger.warn("validation", { email, nested: { target: email, token: "synthetic-token" } });
  await logger.debug("deletion", { user: { email } });
  const text = JSON.stringify(captured);
  assert.equal(text.includes(email), false);
  assert.equal(text.includes(await suppressionHmac(email, key)), true);
  assert.equal(text.includes("synthetic-token"), false);
  assert.match(text, /auth_error/);
  assert.match(text, /validation/);
  assert.match(text, /deletion/);
  captured.length = 0;
  await createEmailSafeLogger(() => undefined, { error: sink, warn: sink, debug: sink }).error(
    "auth_error",
    { email },
  );
  assert.equal(JSON.stringify(captured).includes(email), false);
  assert.match(JSON.stringify(captured), /email_unkeyed/);
  assert.deepEqual(await emailLogFields(email), { email_unkeyed: true });
});

void test("missing key imports nothing; requested sign-in links retain the compatibility policy", async () => {
  const warnings: string[] = [];
  const input = {
    key: () => undefined,
    contains: async () => {
      throw new Error("must not query");
    },
    warn: (message: string) => warnings.push(message),
  };
  assert.deepEqual(
    await unsuppressedRows(
      [{ email: address }],
      createSuppressionCheck({ ...input, purpose: "import" }),
    ),
    [],
  );
  const sendCheck = createSuppressionCheck({ ...input, purpose: "send" });
  let sends = 0;
  const result = await sendSignInEmail(
    {
      from: "test@example.test",
      to: address,
      subject: "fixture",
      text: "fixture",
      html: "fixture",
    },
    {
      apiKey: "synthetic-provider-key",
      deliveryEnabled: true,
      isSuppressed: sendCheck,
      fetchEmail: async () => {
        sends++;
        return new Response(null, { status: 200 });
      },
    },
  );
  assert.equal(result.status, "sent");
  assert.equal(sends, 1);
  assert.equal(warnings.length, 1);
  assert.ok(warnings.every((message) => !message.includes(address) && !message.includes(key)));
});
void test("suppressed send refuses before network or development content logging", async () => {
  let sends = 0;
  const logs: string[] = [];
  const result = await sendEmail(
    {
      from: "test@example.test",
      to: address,
      subject: "fixture",
      text: "secret-link",
      html: "fixture",
    },
    {
      apiKey: undefined,
      deliveryEnabled: false,
      isSuppressed: check,
      fetchEmail: async () => {
        sends++;
        return new Response(null, { status: 200 });
      },
      log: (message) => logs.push(message),
    },
  );
  assert.equal(result.status, "erased");
  assert.equal(sends, 0);
  assert.deepEqual(logs, ["erasure_suppression: delivery refused"]);
});
void test("lookup errors never silently allow imports or sends", async () => {
  await Promise.all(
    (["import", "send"] as const).map(async (purpose) => {
      const broken = createSuppressionCheck({
        purpose,
        key: () => key,
        contains: async () => {
          throw new Error("unavailable");
        },
      });
      await assert.rejects(broken(address), /unavailable/);
    }),
  );
});
function noDatabase(): never {
  throw new Error("No DB read/write should occur for erased users");
}
void test("progress import skips erased user before identity reads or writes", async () => {
  const db: ProgressImportDb = {
    execute: noDatabase,
    query: noDatabase,
    beginTransaction: noDatabase,
    commit: noDatabase,
    rollback: noDatabase,
  };
  const catalog: CbContentCatalog = {
    lessonByRailsId: new Map(),
    lessonBySlug: new Map(),
    courseByRailsPlaylistId: new Map(),
    courseBySlug: new Map(),
    stats: {
      lessonRows: 0,
      lessonRowsWithRailsId: 0,
      duplicateLessonRowsForRailsId: 0,
      courseRows: 0,
      courseRowsWithRailsPlaylistId: 0,
    },
  };
  const now = new Date("2026-01-01T00:00:00Z");
  const receipt = emptyProgressImportReceipt({
    mode: "apply",
    runId: "synthetic",
    source: "fixture",
    afterRailsUserId: 0,
    catalog,
    startedAt: now,
  });
  await importProgressBatch({
    db,
    catalog,
    receipt,
    unmapped: new UnmappedContentTally(),
    apply: true,
    now,
    isSuppressed: check,
    users: [{ railsUserId: 1, email: address, lastActiveAt: now, lessons: [], series: [] }],
  });
  assert.equal(receipt.rows.inserted, 0);
  assert.equal(receipt.rows.updated, 0);
  // An unsuppressed async result must reach identity matching, not be mistaken
  // for a truthy Promise and silently skipped.
  await assert.rejects(
    importProgressBatch({
      db,
      catalog,
      receipt,
      unmapped: new UnmappedContentTally(),
      apply: true,
      now,
      isSuppressed: check,
      users: [
        { railsUserId: 2, email: "kept@example.test", lastActiveAt: now, lessons: [], series: [] },
      ],
    }),
    /No DB read\/write should occur/,
  );
});
void test("published CourseBuilder verification URL cannot mint a magic-link token for an erased address", async () => {
  let minted = 0;
  const adapter = {
    ...getCourseBuilderAdapter(),
    createVerificationToken: guardVerificationToken(check, async () => {
      minted++;
      return null;
    }),
  };
  await assert.rejects(
    createVerificationUrl({
      email: address,
      adapter,
      emailProvider: { id: "fixture", type: "email" },
      authOptions: { secret: "synthetic-auth-secret" },
      baseUrl: "https://example.test",
    }),
    /erasure_suppression/,
  );
  assert.equal(minted, 0);
});
void test("token guard awaits async HMAC results: refuse erased and allow unsuppressed", async () => {
  const mint = guardVerificationToken(check, async (token) => token);
  await assert.rejects(mint({ identifier: address }), /erasure_suppression/);
  assert.deepEqual(await mint({ identifier: "kept@example.test" }), {
    identifier: "kept@example.test",
  });
});
void test("registration stays allowed by default; optional switch refuses erased identities", async () => {
  let registrations = 0;
  const register = async (_email: string) => {
    registrations++;
    return "synthetic-user";
  };
  const allowed = guardEmailOperation(
    check,
    register,
    () => false,
    () => true,
  );
  assert.equal(await allowed(address), "synthetic-user");
  const blocked = guardEmailOperation(
    check,
    register,
    () => true,
    () => true,
  );
  await assert.rejects(blocked(address), /erasure_suppression/);
  assert.equal(registrations, 1);
});
void test("missing key still permits login-token creation even with the identity switch enabled", async () => {
  const warnings: string[] = [];
  const missing = createSuppressionCheck({
    purpose: "send",
    key: () => undefined,
    contains: async () => {
      throw new Error("must not read");
    },
    warn: (message) => warnings.push(message),
  });
  const mint = guardVerificationToken(missing, async (token) => token);
  assert.deepEqual(await mint({ identifier: address }), { identifier: address });
  const register = guardEmailOperation(
    missing,
    async () => "synthetic-user",
    () => true,
    () => false,
  );
  await assert.rejects(register(address), /identity configuration missing/);
  const optionalRegistration = guardEmailOperation(
    missing,
    async () => "synthetic-user",
    () => false,
    () => false,
  );
  await assert.rejects(optionalRegistration(address), /identity configuration missing/);
  assert.equal(warnings.length, 1);
});
void test("loader dry-run validates without a target connection; apply without approval refuses", () => {
  const dir = mkdtempSync(join(tmpdir(), "suppression-loader-"));
  try {
    const file = join(dir, "hashes.txt");
    writeFileSync(file, `${expected}\n`);
    const env = {
      ...process.env,
      DATABASE_URL: "deliberately-invalid",
      EGGHEAD_ERASURE_SUPPRESSION_LOAD_APPROVED: "false",
    };
    const output = execFileSync(
      process.execPath,
      ["--import", "tsx", "scripts/erasure-suppression-load.ts", "--file", file],
      { env, encoding: "utf8" },
    );
    assert.match(output, /"writes":0/);
    assert.ok(!output.includes(expected));
    const apply = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/erasure-suppression-load.ts", "--file", file, "--apply"],
      { env, encoding: "utf8" },
    );
    assert.equal(apply.status, 1);
    assert.match(apply.stderr, /refused or failed/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
void test("export uses read-only Postgres, forwards no unrelated secrets, and writes only hashes with mode 600", () => {
  const dir = mkdtempSync(join(tmpdir(), "suppression-export-"));
  try {
    const probe = join(dir, "probe.txt");
    const sql = join(dir, "sql.txt");
    const psql = join(dir, "psql");
    writeFileSync(
      psql,
      `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(probe)}, JSON.stringify({options:process.env.PGOPTIONS,args:process.argv.slice(2),unrelated:!!process.env.UNRELATED_SECRET}));\nfs.writeFileSync(${JSON.stringify(sql)}, fs.readFileSync(0, 'utf8'));\nprocess.stdout.write(${JSON.stringify(`${expected}\n`)});\n`,
      { mode: 0o700 },
    );
    const file = join(dir, "hashes.txt");
    const env = {
      ...process.env,
      PATH: `${dir}:${process.env["PATH"] ?? ""}`,
      DATABASE_URL: "postgres://synthetic:synthetic@invalid.example.test/fixture",
      UNRELATED_SECRET: "synthetic-not-forwarded",
    };
    const output = execFileSync(
      process.execPath,
      ["--import", "tsx", "scripts/erasure-suppression-export.ts", file],
      { env, encoding: "utf8" },
    );
    assert.equal(readFileSync(file, "utf8"), `${expected}\n`);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(readFileSync(probe, "utf8"), /default_transaction_read_only=on/);
    assert.match(readFileSync(probe, "utf8"), /"unrelated":false/);
    assert.match(readFileSync(sql, "utf8"), /BEGIN READ ONLY/);
    assert.match(readFileSync(sql, "utf8"), /email_hmac IS NOT NULL/);
    assert.ok(!output.includes(expected));
    const repeated = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/erasure-suppression-export.ts", file],
      { env, encoding: "utf8" },
    );
    assert.equal(repeated.status, 1);
    assert.equal(readFileSync(file, "utf8"), `${expected}\n`);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
void test("hash-only export parser refuses raw values and extra columns", () => {
  assert.deepEqual(parseSuppressionHashes(`${expected}\n${expected}\n`), [expected]);
  assert.throws(() => parseSuppressionHashes(address), /hash|HMAC/);
  assert.throws(() => parseSuppressionHashes(`${expected},extra`), /hash|HMAC/);
});
