import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { suppressionTable, liftColumns } from "./marketing-lift-fixture";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { EXPORT_CAPTURE_SKEW_MS } from "../apps/web/src/signup/legacy-identity-index";
import { POST as postAddress } from "../apps/web/src/app/api/old-mail/address/route";
import { GET as getMail, POST as postMail } from "../apps/web/src/app/api/old-mail/route";
import { GET as addressFormPage } from "../apps/web/src/app/unsubscribe/route";
import { sequence } from "./erasure-cb-sequence";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { after, beforeEach, mock, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import { sql } from "drizzle-orm";
import mysql from "mysql2/promise";
import { closeEggheadDatabase, getEggheadDatabase } from "../apps/web/src/db/adapter";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
import { deliveryLinks } from "../apps/web/src/db/old-mail";
import { copyAtSignup } from "../apps/web/src/marketing/copy";
import {
  closeMarketingListDatabase,
  getMarketingListDatabase,
} from "../apps/web/src/marketing/list-database";
import { markerRow } from "../apps/web/src/marketing/marker";
import { forwardStop } from "../apps/web/src/coursebuilder/customer-io";
import { POST as receive } from "../apps/web/src/app/api/marketing/cio/route";
import { unsubscribePage } from "../apps/web/src/marketing/page-routes";
import { oldMail, addressPage } from "../apps/web/src/old-mail/handler";
import { expiresAt } from "../apps/web/src/old-mail/identity";
import { deliveryMonth, targetKey } from "../apps/web/src/old-mail/links";
import { recentTyped } from "../apps/web/src/old-mail/limits";
import { deliveryRow } from "../apps/web/src/old-mail/lookup";
import { oldMailStops } from "../apps/web/src/old-mail/stops";
import targets from "../apps/web/src/old-mail/targets.json";
import { loadDeliveries, runOldMail } from "./marketing-old-mail";
import { useSiteLogins } from "./marketing-logins";

process.env["EGGHEAD_RUNTIME"] = "local";
const url = process.env["MARKETING_MYSQL_URL"];
if (!url) throw new Error("Use a disposable local marketing_test");
assert.equal(assertLocalDockerDatabaseUrl(url).database, "marketing_test");
const setup = await mysql.createConnection(url);
await setup.query("CREATE DATABASE marketing_old_mail_test");
await setup.end();
const testUrl = new URL("/marketing_old_mail_test", url).href;
const pool = mysql.createPool(testUrl);
await useSiteLogins(pool, testUrl);
// The fixture and operator commands keep their own connection.
const db = drizzle(pool);
// Also intercept the named import used by the real forwarder.
type Reply = (response: PassThrough) => void;
const outbound = mock.method(
  https,
  "request",
  (_options: https.RequestOptions, _reply: Reply): PassThrough => assert.fail("Unexpected request"),
);
syncBuiltinESMExports();
after(() => {
  outbound.mock.restore();
  syncBuiltinESMExports();
  assert.equal(outbound.mock.callCount(), 0);
});
after(closeMarketingListDatabase);
after(closeEggheadDatabase);
after(() => pool.end());
const key = "synthetic-marketing",
  blockKey = "synthetic-block",
  origin = "https://email.egghead.io";
const originKey = "fixture-".repeat(5);
const signingKey = "synthetic-signing";
const email = "person@example.invalid",
  contact = "co_123456789abcd";
const block = await suppressionHmac(email, blockKey),
  address = await suppressionHmac(email, key);
function number(n: number, size = 28) {
  const bytes = Buffer.alloc(size, n);
  bytes.writeUIntBE(Date.UTC(2026, 1, 1), size - 16, 6);
  return bytes.toString("base64").replaceAll("/", "_").replaceAll("+", "-");
}
const id = number(1),
  path = "/unsubscribe/" + id,
  one = "List-Unsubscribe=One-Click";
const outside = "https://example.org/path?id=2#part";
const service = {
  ...oldMailStops(getMarketingListDatabase),
  forward: async () => assert.fail("Unexpected forwarding"),
  targets: new Set([...targets, targetKey(outside)]),
};
const member = async () =>
  pool.execute("INSERT INTO egghead_User VALUES ('member',?,?)", [email, contact]);
const rows = () =>
  db
    .select()
    .from(stops)
    .where(sql`kind<>'key'`)
    .orderBy(stops.kind);
const maps = () => db.select().from(deliveryLinks);
const insert = async (who: string | null = contact, same = true) =>
  db.insert(deliveryLinks).values(deliveryRow(id, who, block, address, same));
await pool.query(
  readFileSync("apps/web/src/marketing/migrations/0001-marketing-opt-out.sql", "utf8"),
);
await pool.query(
  "ALTER TABLE egghead_MarketingOptOut ADD INDEX MarketingOptOut_refused(refusedAt,id)",
);
await pool.query(readFileSync("apps/web/src/old-mail/migrations/0001-old-mail.sql", "utf8"));
await pool.query(
  "CREATE TABLE egghead_User (id VARCHAR(255) PRIMARY KEY, email VARCHAR(255) UNIQUE, legacyContactId VARCHAR(64) UNIQUE)",
);
await pool.query(suppressionTable);
await pool.query(liftColumns);
await pool.query(
  readFileSync("apps/web/src/signup/migrations/0004-member-email-change.sql", "utf8"),
);
const capturedAt = new Date(Date.now() - 60_000);
const providerCheckStartedAt = new Date(capturedAt.getTime() - 600_000);
const exportTimes = {
  capturedAt: capturedAt.getTime(),
  providerCheckStartedAt: providerCheckStartedAt.getTime(),
};
await pool.query(
  "CREATE TABLE egghead_LegacyIdentityIndexLock(id INT PRIMARY KEY,suppressionKeyFingerprint CHAR(64),lastErasureAppliedAt BIGINT)",
);
await pool.execute("INSERT INTO egghead_LegacyIdentityIndexLock VALUES(1,?,1)", [
  await suppressionKeyFingerprint(blockKey),
]);
beforeEach(async () => {
  Object.assign(process.env, {
    CUSTOMERIO_WEBHOOK_SIGNING_KEY: signingKey,
    EGGHEAD_OLD_MAIL_FORWARD: "false",
    EGGHEAD_MARKETING_DELIVERY: "false",
    EGGHEAD_MARKETING_CIO_REPORTS: "false",
    EGGHEAD_OLD_MAIL_PREVIOUS_ORIGIN_KEY: "",
    EGGHEAD_OLD_MAIL_LINKS: "true",
    EGGHEAD_OLD_MAIL_ORIGIN_KEY: originKey,
    EGGHEAD_MARKETING_PAGES: "true",
    EGGHEAD_MARKETING_OPT_OUT: "true",
    EGGHEAD_MARKETING_HMAC_KEY: key,
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: blockKey,
  });
  await pool.query("DELETE FROM egghead_MarketingOptOut");
  await pool.query("DELETE FROM egghead_ErasureSuppression");
  await pool.query("DELETE FROM egghead_User");
  await pool.query("DELETE FROM egghead_MemberEmailChange");
  await pool.query("DELETE FROM egghead_MarketingDeliveryLink");
  await db.insert(stops).values(markerRow(key));
});
function request(link: string, body?: string | FormData, source?: string, method?: string) {
  const headers = new Headers({ "x-egghead-mail-key": originKey, "x-egghead-mail-path": link });
  if (source) headers.set("origin", source);
  if (typeof body === "string") headers.set("content-type", "application/x-www-form-urlencoded");
  return new Request("https://egghead.io/api/old-mail", {
    headers,
    method: method ?? (body ? "POST" : "GET"),
    ...(body ? { body } : {}),
  });
}
const visit = (link: string, body?: string | FormData, source?: string) =>
  oldMail(request(link, body, source), service);
const form = "/unsubscribe/address";
const direct = "https://egghead.io/unsubscribe";
const type = (body: string, source = "https://egghead.io") =>
  postAddress(
    new Request("https://egghead.io/api/old-mail/address", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: source },
      body,
    }),
  );
const click = (href: string) =>
  "/e/c/" +
  Buffer.from(JSON.stringify({ email_id: "example", href, internal: "test", link_id: 1 })).toString(
    "base64url",
  ) +
  "/" +
  "a".repeat(64);
const location = async (href: string) => (await visit(click(href))).headers.get("location");
void test("the site login can read the list but cannot lock it for update or write it", async () => {
  const site = getEggheadDatabase();
  assert.equal((await site.select().from(stops)).length, 1);
  await assert.rejects(site.select().from(stops).for("update").execute(), { errno: 1142 });
  await assert.rejects(site.insert(stops).values(markerRow(key)).execute(), { errno: 1142 });
});
void test("the mail route saves a one-click stop with a read-only site login", async () => {
  await member();
  await insert();
  assert.match(await (await getMail(request(path))).text(), /name="stop"/);
  assert.deepEqual(await rows(), []);
  assert.equal((await postMail(request(path, one))).status, 200);
  assert.deepEqual(
    (await rows()).map((r) => [r.source, r.identifier]),
    [
      ["old-mail-address", address],
      ["old-mail-contact", contact],
    ],
  );
});
void test("the address route saves a typed stop with a read-only site login", async () => {
  assert.equal((await type("email=" + email)).status, 200);
  assert.deepEqual(
    (await rows()).map((r) => [r.source, r.identifier]),
    [["old-mail-typed", address]],
  );
});
void test("a refused list login leaves both routes off or retriable without saving", async (t) => {
  await insert();
  await closeMarketingListDatabase();
  const writer = process.env["MARKETING_LIST_DATABASE_URL"];
  assert.ok(writer);
  const log = t.mock.method(console, "error", () => {});
  try {
    process.env["MARKETING_LIST_DATABASE_URL"] = "invalid";
    process.env["EGGHEAD_OLD_MAIL_LINKS"] = "false";
    assert.equal((await postMail(request(path, one))).status, 404);
    assert.equal((await type("email=" + email)).status, 404);
    assert.equal(log.mock.callCount(), 0);
    process.env["EGGHEAD_OLD_MAIL_LINKS"] = "true";
    assert.equal((await postMail(request(path, one))).status, 503);
    assert.equal((await type("email=" + email)).status, 503);
    assert.equal(
      log.mock.calls.filter(
        (call) => call.arguments[0] === "marketing_list_login count=1 alert=marketing-list-login",
      ).length,
      2,
    );
    assert.deepEqual(await rows(), []);
  } finally {
    process.env["MARKETING_LIST_DATABASE_URL"] = writer;
  }
});
void test("the switch and private origin key protect both routes, including the pixel", async () => {
  const bad = request(path, one);
  bad.headers.delete("x-egghead-mail-key");
  assert.equal((await oldMail(bad, service)).status, 404);
  process.env["EGGHEAD_OLD_MAIL_LINKS"] = "false";
  assert.equal((await visit("/e/o/abcd==")).status, 404);
  assert.equal((await type("email=" + email)).status, 404);
  assert.equal(addressFormPage().status, 404);
  assert.equal((await visit(path, one)).status, 404);
});
void test("a pixel never touches the list or sets cookies, including HEAD", async () => {
  const never = { ...service, delivery: async () => assert.fail() };
  const pixel = await oldMail(request("/e/o/abcd=="), never);
  assert.equal(pixel.headers.has("set-cookie"), false);
  assert.equal(pixel.headers.get("content-type"), "image/gif");
  assert.equal(Buffer.from(await pixel.arrayBuffer()).readUInt32LE(6), 65537);
  assert.equal((await oldMail(request(path, undefined, undefined, "HEAD"), never)).body, null);
});
void test("clicks match a whole mailed URL with tracking removed and send new or private links home", async () => {
  assert.equal(await location(outside.replace("#", "&utm_source=mail&cio_id=x#")), outside);
  assert.equal(
    await location("http://egghead.io/a?id=1&utm_content=x"),
    "https://egghead.io/a?id=1",
  );
  const course = "build-and-deploy-react-native-apps-with-expo-eas-85ab521e";
  assert.equal(
    await location("https://app.egghead.io/playlists/" + course),
    "https://egghead.io/" + course,
  );
  await sequence(
    [
      outside + "x",
      outside.replace("id=2", "id=1"),
      "https://email.egghead.io/a",
      "https://egghead.io@other.invalid",
      "javascript:void(0)",
      "https://egghead.io//example.org",
    ],
    async (href) => {
      assert.equal(await location(href), "https://egghead.io/");
    },
  );
  assert.equal((await visit("/e/c/bad/sig")).headers.get("location"), "https://egghead.io/");
});
void test("wrapped stops always ask. Bare numbers and prefixes cannot stop anyone on either site", async () => {
  const base = "https://egghead.io/unsubscribed?cio_id=";
  assert.equal(
    await location(base + contact + "&ask=0&from=onboarding&utm_source=old"),
    base + contact + "&ask=1&from=onboarding",
  );
  assert.equal(await location(base + contact + "&ask=0"), base + contact + "&ask=1");
  process.env["EGGHEAD_MARKETING_PAGES"] = "false";
  assert.equal(await location(base + contact), direct);
  process.env["EGGHEAD_MARKETING_PAGES"] = "true";
  await insert();
  await sequence(["123456", id.slice(0, 12)], async (value) => {
    assert.match(await unsubscribePage(new Request(base + value)).text(), /couldn’t unsubscribe/);
    assert.equal(await location(base + value), direct);
    assert.equal((await visit("/unsubscribe/" + value, one)).status, 404);
  });
  assert.equal((await rows()).length, 0);
});
void test("the GET offers a button without a name, scanners cannot submit it, unknown links get a form", async () => {
  await member();
  await insert();
  const text = await (await visit(path)).text();
  assert.match(text, /name="stop"/);
  for (const field of ["<script", email, id, contact, 'name="email"'])
    assert.ok(!text.includes(field));
  assert.equal((await visit("/unsubscribe/" + number(2))).headers.get("location"), direct);
  assert.match(await addressFormPage().text(), /Enter the email/);
  assert.equal((await visit(path, "stop=1")).status, 403);
  assert.equal((await rows()).length, 0);
  assert.match(await (await visit(path, "stop=1", origin)).text(), /been unsubscribed/);
  assert.equal((await rows()).length, 2);
});
void test("both one-click encodings, escaped padding and retries give an empty receipt after saving", async () => {
  await member();
  await insert();
  const multi = new FormData();
  multi.set("List-Unsubscribe", "One-Click");
  await sequence(
    [await visit(path.replaceAll("=", "%3D"), multi), await visit(path, one)],
    async (response) => {
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "");
      assert.equal(response.headers.has("location"), false);
    },
  );
  const saved = await rows();
  assert.deepEqual(
    saved.map((r) => r.identifier),
    [address, contact],
  );
  assert.equal(new Set(saved.map((r) => r.eventKey)).size, 2);
  const stored = JSON.stringify(await maps());
  for (const field of [email, id, contact]) assert.ok(!stored.includes(field));
  assert.equal(deliveryMonth(id), "2026-02");
});
void test("an address without a contact still stops mail. A changed or unknown address stops only the contact", async () => {
  await insert(null, false);
  await visit(path, one);
  assert.deepEqual(
    (await rows()).map((r) => r.identifier),
    [address],
  );
  await pool.query("DELETE FROM egghead_MarketingOptOut WHERE kind='address'");
  await pool.query("DELETE FROM egghead_MarketingDeliveryLink");
  await insert();
  await pool.execute("INSERT INTO egghead_User VALUES ('member','different@example.invalid',?)", [
    contact,
  ]);
  await visit(path, one);
  assert.deepEqual(
    (await rows()).map((r) => r.identifier),
    [contact],
  );
});
void test("blocked, lifted and expired shortcuts never save, including from a stale form", async (t) => {
  await insert();
  await pool.execute(
    "INSERT INTO egghead_ErasureSuppression(hmac,source,liftedAt) VALUES (?,'confirmed_erasure',NOW())",
    [block],
  );
  process.env["EGGHEAD_OLD_MAIL_FORWARD"] = "true";
  process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = "true";
  assert.equal((await visit(path, one)).status, 200);
  assert.equal((await visit(path, "stop=1", origin)).headers.get("location"), direct);
  await pool.query("DELETE FROM egghead_ErasureSuppression");
  t.mock.method(Date, "now", () => expiresAt);
  assert.equal((await visit(path, one)).status, 404);
  assert.equal((await visit(path)).headers.get("location"), direct);
  assert.equal((await rows()).length, 0);
});
void test("a database failure retries and rolls back the earlier contact stop", async () => {
  await member();
  await insert();
  await pool.query(
    "CREATE TRIGGER fail_stop BEFORE INSERT ON egghead_MarketingOptOut FOR EACH ROW BEGIN IF NEW.kind='address' THEN SIGNAL SQLSTATE '45000'; END IF; END",
  );
  assert.equal((await visit(path, one)).status, 503);
  assert.match(await (await visit(path, "stop=1", origin)).text(), /Please try again/);
  assert.equal((await rows()).length, 0);
  await pool.query("DROP TRIGGER fail_stop");
});
void test("only the limited route handles a single typed address, with no account disclosure", async () => {
  const body = "email=" + email;
  await pool.execute("INSERT INTO egghead_User VALUES ('member',?,?)", [email, contact]);
  assert.equal((await visit(path, body, origin)).status, 400);
  assert.equal((await visit(form, body, origin)).status, 404);
  assert.equal((await type(body, "https://example.org")).status, 403);
  assert.equal((await type(body + "&" + body)).status, 400);
  assert.equal((await type("email=" + "a".repeat(2100))).status, 400);
  assert.equal((await type(one)).status, 400);
  await sequence([email, email, "another@example.invalid"], async (field) => {
    const text = await (await type("email=" + field)).text();
    assert.match(text, /been unsubscribed/);
    assert.ok(!text.includes(field));
  });
  assert.equal((await rows()).length, 2);
  assert.ok((await rows()).every((r) => r.kind === "address" && r.source === "old-mail-typed"));
});
void test("the shared limit only alerts on the existing time index and leaves one-click available", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  await member();
  const [plan] = await db.execute(sql`EXPLAIN ${recentTyped}`);
  assert.match(JSON.stringify(plan), /"key":"MarketingOptOut_refused"/);
  await db.insert(stops).values(
    Array.from({ length: 100 }, (_, i) => ({
      kind: "address" as const,
      id: String(i),
      source: "old-mail-typed",
      identifier: "a" + i,
      eventKey: "e" + i,
      refusedAt: new Date(),
    })),
  );
  const response = await type("email=" + email);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /been unsubscribed/);
  assert.equal(log.mock.calls[0]?.arguments[0], "old_mail_failed count=1 alert=old-mail-volume");
  await insert();
  assert.equal((await visit(path, one)).status, 200);
  assert.equal((await rows()).length, 103);
});
void test("load a whole mailing, skip blocked, unsent and unidentifiable rows, and never rebind a delivery", async () => {
  const line = (n: number, who = contact, h = block, a = address, sent = "1") =>
    [number(n), who, "1234", "2026-02-01", "newsletter1", h, a, "1", sent].join("\t") + "\n";
  const load = (input: string, apply = true) =>
    loadDeliveries(db, input, "2026-01-01", apply, exportTimes);
  await pool.execute(
    "INSERT INTO egghead_ErasureSuppression(hmac,source) VALUES (?,'confirmed_erasure')",
    ["1".repeat(64)],
  );
  const input =
    line(2) +
    line(3, "123") +
    line(4, "", "", "") +
    line(5, contact, "1".repeat(64)) +
    line(6, contact, block, address, "0");
  assert.equal((await load(input, false)).pending, 2);
  assert.equal((await maps()).length, 0);
  await assert.rejects(load(input + line(2)));
  await assert.rejects(load(input + "bad\n"));
  assert.equal((await maps()).length, 0);
  const result = await load(input);
  assert.deepEqual(
    [result.written, result.blocked, result.neither, result.unsent, result.addressOnly],
    [2, 1, 1, 1, 1],
  );
  assert.equal((await load(input)).existing, 2);
  await assert.rejects(load(line(2, "co_abcdefghijklm")));
  assert.equal((await maps()).length, 2);
});

void test("whole unknown one-click requests preserve the wire body. Failures retry", async () => {
  await member();
  await insert();
  const unknown = number(4).replaceAll("=", "%3D");
  const unmatched = "/unsubscribe/" + unknown;
  assert.equal((await visit(unmatched, one)).status, 404);
  assert.equal((await visit(path, one)).status, 200);
  process.env["EGGHEAD_OLD_MAIL_FORWARD"] = "true";
  process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = "true";
  assert.equal((await visit("/unsubscribe/12345", one)).status, 404);
  assert.equal((await visit(unmatched)).status, 302);
  const multi = new FormData();
  multi.set("List-Unsubscribe", "One-Click");
  await sequence([one, multi], async (body) => {
    const req = request(unmatched, body);
    const copy = Buffer.from(await req.clone().arrayBuffer());
    let calls = 0;
    const result = await oldMail(req, {
      ...service,
      forward: async (segment, input) => {
        calls++;
        assert.equal(segment, unknown);
        assert.equal(input.type, req.headers.get("content-type"));
        assert.deepEqual(Buffer.from(input.body), copy);
        return true;
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.status, 200);
  });
  assert.equal(
    (await oldMail(request(unmatched, one), { ...service, forward: async () => false })).status,
    503,
  );
  assert.equal(
    (
      await oldMail(request(unmatched, one), {
        ...service,
        forward: async () => {
          throw new Error();
        },
      })
    ).status,
    503,
  );
  assert.equal((await rows()).length, 2);
});

void test("the CLI binds the provider check start and rejects a deletion during the check or within the clock margin", async () => {
  process.env["MARKETING_WRITER_DATABASE_URL"] = testUrl;

  const dir = await mkdtemp("/dev/shm/old-mail-");
  const file = dir + "/test.tsv";
  const input =
    [id, contact, "123", "2026-02-01", "newsletter2", block, address, "1", "1"].join("\t") + "\n";
  const invoke = async (...args: string[]) => {
    const lines: string[] = [];
    const exit = await runOldMail(
      ["--file", file, "--captured-at", capturedAt.toISOString(), ...args],
      (s) => lines.push(s),
    );
    const output = lines.join("");
    for (const privatePart of [id, contact, email, block, address, file])
      assert.ok(!output.includes(privatePart));
    const result = z
      .object({
        plan: z.string().optional(),
        written: z.number().optional(),
        providerCheckStartedAt: z.string().optional(),
      })
      .parse(JSON.parse(output));
    return { exit, ...result };
  };
  const checked = (time: Date, ...args: string[]) =>
    invoke("--provider-check-started-at", time.toISOString(), ...args);
  const run = (...args: string[]) => checked(providerCheckStartedAt, ...args);
  try {
    await writeFile(file, input, { mode: 0o600 });
    assert.equal((await invoke()).exit, 2);
    assert.equal(
      (await invoke("--provider-checked-at", providerCheckStartedAt.toISOString())).exit,
      2,
    );
    assert.equal((await checked(new Date(capturedAt.getTime() + 1))).exit, 2);
    assert.equal((await checked(capturedAt)).exit, 0);
    const plan = await run();
    assert.equal(plan.exit, 0);
    assert.equal(plan.providerCheckStartedAt, providerCheckStartedAt.toISOString());
    assert.equal((await maps()).length, 0);
    assert.ok(plan.plan);
    const apply = ["--apply", "--plan", plan.plan];
    assert.equal((await invoke(...apply)).exit, 2);
    assert.equal((await checked(capturedAt, ...apply)).exit, 2);
    const lastDeletion = (offset: number) =>
      pool.execute("UPDATE egghead_LegacyIdentityIndexLock SET lastErasureAppliedAt=?", [
        providerCheckStartedAt.getTime() + offset,
      ]);
    // The export starts ten minutes later, even if this check missed a deletion.
    await sequence([1, 0, -1, -EXPORT_CAPTURE_SKEW_MS], async (offset) => {
      await lastDeletion(offset);
      assert.equal((await run()).exit, 2, String(offset));
      assert.equal((await run(...apply)).exit, 2, String(offset));
    });
    await writeFile(file, input.replace(/1\n$/, "0\n"));
    assert.equal((await run()).exit, 2);
    await writeFile(file, input);
    await lastDeletion(-EXPORT_CAPTURE_SKEW_MS - 1);
    assert.equal((await run()).exit, 0);
    assert.equal((await maps()).length, 0);
    assert.equal((await run(...apply, "--since", "2025-01-01")).exit, 2);
    await writeFile(file, input.replace(contact, ""));
    assert.equal((await run(...apply)).exit, 2);
    await writeFile(file, input);
    assert.equal((await run(...apply)).written, 1);
    assert.equal((await run(...apply)).written, 0);
    await pool.query("DELETE FROM egghead_MarketingDeliveryLink");
    await pool.execute("UPDATE egghead_LegacyIdentityIndexLock SET lastErasureAppliedAt=?", [
      Date.now(),
    ]);
    assert.equal((await run(...apply)).exit, 2);
    assert.equal((await maps()).length, 0);
  } finally {
    await pool.query("UPDATE egghead_LegacyIdentityIndexLock SET lastErasureAppliedAt=1");
    await rm(dir, { recursive: true, force: true });
  }
});

void test("a missing limit index never loses a stop or changes the receipt", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  await pool.query("ALTER TABLE egghead_MarketingOptOut DROP INDEX MarketingOptOut_refused");
  try {
    const response = await type("email=" + email);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /been unsubscribed/);
    assert.equal((await rows()).length, 1);
    assert.equal(log.mock.calls[0]?.arguments[0], "old_mail_failed count=1 alert=old-mail-count");
    await insert();
    assert.equal((await visit(path, one)).status, 200);
  } finally {
    await pool.query(
      "ALTER TABLE egghead_MarketingOptOut ADD INDEX MarketingOptOut_refused(refusedAt,id)",
    );
  }
});

const release = () =>
  pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state) VALUES ('move','prior',?,REPEAT('d',64),'released')",
    [block],
  );

for (const moved of [false, true])
  void test(
    moved
      ? "a new signup at a released address does not inherit the old contact's stop"
      : "an unsubscribe before signup follows the address onto the new account",
    async () => {
      await insert();
      if (moved) await release();
      assert.equal((await visit(path, one)).status, 200);
      await db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO egghead_User VALUES ('signup',${email},NULL)`);
        await copyAtSignup(tx, "signup", email);
      });
      const saved = await rows();
      assert.deepEqual(
        saved.map((r) => r.identifier),
        moved ? [contact] : [address, contact, "signup"],
      );
      if (!moved) {
        const original = saved.find((r) => r.kind === "address");
        const copy = saved.find((r) => r.kind === "user");
        assert.ok(original && copy);
        assert.equal(copy.originalId, original.id);
        assert.equal(copy.eventKey, original.eventKey);
        assert.equal(copy.endedAt, null);
      }
    },
  );

void test("all complete sizes can stop, and concurrent submissions leave one open stop per identifier", async () => {
  await member();
  await sequence([24, 25, 27, 28, 29], async (size) => {
    const delivery = number(size, size);
    await db.insert(deliveryLinks).values(deliveryRow(delivery, contact, block, address, true));
    const clickPath = "/unsubscribe/" + delivery;
    assert.match(await (await visit(clickPath)).text(), /name="stop"/);
    const responses = await Promise.all([visit(clickPath, one), visit(clickPath, one)]);
    assert.deepEqual(
      responses.map((r) => r.status),
      [200, 200],
    );
  });
  assert.equal((await rows()).length, 2);
});

void test("a second origin key needs the first, and request headers and errors stay out of logs", async (t) => {
  const lines: unknown[][] = [];
  for (const method of ["log", "error", "warn", "info", "debug"] as const)
    t.mock.method(console, method, (...args: unknown[]) => {
      lines.push(args);
    });
  const second = "alternate".repeat(5);
  process.env["EGGHEAD_OLD_MAIL_PREVIOUS_ORIGIN_KEY"] = second;
  const via = (candidate: string) => {
    const req = request(path, one);
    req.headers.set("x-egghead-mail-key", candidate);
    return req;
  };
  await sequence([originKey, second], async (candidate) => {
    assert.equal((await oldMail(via(candidate), service)).status, 404);
    assert.equal(
      (
        await oldMail(via(candidate), {
          ...service,
          delivery: async () => {
            throw new Error(candidate + path);
          },
        })
      ).status,
      503,
    );
  });
  assert.equal((await oldMail(via("x".repeat(40)), service)).status, 404);
  process.env["EGGHEAD_OLD_MAIL_ORIGIN_KEY"] = "short";
  assert.equal((await oldMail(via(second), service)).status, 404);
  assert.equal(lines.length, 4);
  for (const line of lines) {
    assert.equal(line.length, 1);
    assert.match(
      String(line[0]),
      /^old_mail_(unmatched count=1 month=2026-02|failed count=1 alert=old-mail-stop)$/,
    );
  }
});
void test("known stops forward only after commit. A failed send keeps the receipt and has its own alert", async (t) => {
  await member();
  await insert();
  process.env["EGGHEAD_OLD_MAIL_FORWARD"] = "true";
  process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = "true";
  const log = t.mock.method(console, "error", () => {});
  await sequence([true, false], async (button) => {
    await pool.query("DELETE FROM egghead_MarketingOptOut WHERE kind<>'key'");
    let sent = false;
    const response = await oldMail(
      request(path, button ? "stop=1" : one, button ? origin : undefined),
      {
        ...service,
        forward: async (segment, input) => {
          sent =
            segment === id &&
            Buffer.from(input.body).toString() === one &&
            input.type === "application/x-www-form-urlencoded" &&
            (await rows()).length === 2;
          if (button) throw new Error("unavailable");
          return false;
        },
      },
    );
    assert.equal(sent, true);
    assert.equal(response.status, 200);
    if (button) assert.match(await response.text(), /been unsubscribed/);
    else assert.equal(await response.text(), "");
  });
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments[0]),
    Array(2).fill("old_mail_failed count=1 alert=old-mail-saved-forward"),
  );
});
void test("incomplete bodies retry, invalid and oversized forms do not", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const broken = () =>
    new Request("https://egghead.io/api/old-mail", {
      method: "POST",
      headers: request(path, one, "https://egghead.io").headers,
      body: new ReadableStream({
        start(c) {
          c.error(new Error("aborted"));
        },
      }),
      duplex: "half",
    } as RequestInit);
  assert.equal((await oldMail(broken(), service)).status, 503);
  assert.equal((await addressPage(broken(), service)).status, 503);
  assert.equal((await visit(path, "x".repeat(3000))).status, 400);
  assert.equal((await visit(path, "stop=0")).status, 400);
  t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());
  assert.equal((await visit(path, one)).status, 503);
  assert.equal(log.mock.callCount(), 3);
  assert.equal((await rows()).length, 0);
});
void test("only mail buttons and their retry can follow a redirect to the address form", async () => {
  await insert();
  const retry = await oldMail(request(path, "stop=1", origin), {
    ...service,
    delivery: async () => {
      throw new Error();
    },
  });
  for (const res of [await visit(path), retry])
    assert.match(
      res.headers.get("content-security-policy") ?? "",
      /form-action 'self' https:\/\/egghead.io;/,
    );
  assert.match(
    addressFormPage().headers.get("content-security-policy") ?? "",
    /form-action 'self';/,
  );
});
// Simulate the provider reporting its recipient to the actual receiver.
async function reportStop(recipient: string, addressOnly = false) {
  const timestamp = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    event_id: "received",
    metric: "unsubscribed",
    timestamp,
    data: addressOnly ? { recipient } : { recipient, customer_id: contact },
  });
  const signature = createHmac("sha256", signingKey)
    .update("v0:" + timestamp + ":" + body)
    .digest("hex");
  const post = () =>
    receive(
      new Request("https://egghead.io/api/marketing/cio", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-cio-timestamp": String(timestamp),
          "x-cio-signature": signature,
        },
      }),
    );
  assert.equal((await post()).status, 200);
  const saved = await rows();
  assert.deepEqual(
    saved.map((r) => r.identifier),
    [await suppressionHmac(recipient, key), ...(addressOnly ? [] : [contact])],
  );
  assert.ok(saved.every((r) => r.source === "customerio-webhook" && !r.endedAt));
  assert.equal((await post()).status, 200);
  assert.deepEqual(await rows(), saved);
}

for (const [forward, reports, unknownStatus, movedStatus] of [
  [false, true, 404, 503],
  [true, false, 404, 503],
  [true, true, 200, 200],
] as const) {
  for (const moved of [false, true])
    void test(`one-click with ${moved ? "a moved address" : "an unknown ID"}, forwarding ${forward}, reports ${reports}`, async (t) => {
      process.env["EGGHEAD_OLD_MAIL_FORWARD"] = String(forward);
      process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = String(reports);
      if (moved) {
        await insert(null);
        await release();
      }
      const count = t.mock.method(console, "info", () => {});
      const errors = t.mock.method(console, "error", () => {});
      const accepted = t.mock.fn(async () => true);
      const response = await oldMail(request(path, one), { ...service, forward: accepted });
      assert.equal(response.status, moved ? movedStatus : unknownStatus);
      assert.equal(await response.text(), "");
      assert.equal(response.headers.has("location"), false);
      assert.equal(accepted.mock.callCount(), forward && reports ? 1 : 0);
      assert.deepEqual(
        count.mock.calls.map((c) => c.arguments),
        moved ? [] : [["old_mail_unmatched count=1 month=2026-02"]],
      );
      assert.deepEqual(await rows(), []);
      assert.deepEqual(
        errors.mock.calls.map((c) => c.arguments),
        [
          ...(forward && !reports ? [["old_mail_failed count=1 alert=old-mail-reports"]] : []),
          ...(moved && movedStatus === 503
            ? [["old_mail_failed count=1 alert=old-mail-moved"]]
            : []),
        ],
      );
      if (forward && reports) await reportStop(moved ? "current@example.invalid" : email);
    });
}
void test("a moved delivery can return through an address-only report", async (t) => {
  await insert(null);
  await release();
  process.env["EGGHEAD_OLD_MAIL_FORWARD"] = "true";
  process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = "true";
  assert.equal(outbound.mock.callCount(), 0);
  t.after(() => outbound.mock.resetCalls());
  outbound.mock.mockImplementationOnce((options: https.RequestOptions, reply: Reply) => {
    assert.equal(options.hostname, "track.customer.io");
    assert.equal(options.method, "POST");
    assert.equal(options.path, path);
    const sent = new PassThrough();
    sent.once("finish", () => {
      const response = Object.assign(new PassThrough(), { statusCode: 200, complete: true });
      reply(response);
      response.end();
    });
    return sent;
  });
  const response = await postMail(request(path, one));
  assert.equal(response.status, 200);
  assert.equal(outbound.mock.callCount(), 1);
  assert.deepEqual(await rows(), []);
  await reportStop("current@example.invalid", true);
  assert.deepEqual(
    (await rows()).map((r) => r.kind),
    ["address"],
  );
});
void test("the real forwarder refuses when reports stop", () => {
  process.env["EGGHEAD_OLD_MAIL_FORWARD"] = "true";
  assert.throws(
    () =>
      forwardStop(id, {
        kind: "one-click",
        body: new TextEncoder().encode(one),
        type: "application/x-www-form-urlencoded",
      }),
    /unavailable/,
  );
  assert.equal(outbound.mock.callCount(), 0);
});
for (const match of ["known", "unknown", "moved"]) {
  void test("expiry between the two forwarding checks for a " + match + " delivery", async (t) => {
    if (match === "known") await insert();
    if (match === "moved") {
      await insert(null);
      await release();
    }
    process.env["EGGHEAD_OLD_MAIL_FORWARD"] = "true";
    process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = "true";
    const late = t.mock.fn((...input: Parameters<typeof forwardStop>) => {
      t.mock.method(Date, "now", () => expiresAt);
      return forwardStop(...input);
    });
    const response = await oldMail(request(path, one), { ...service, forward: late });
    assert.equal(late.mock.callCount(), 1);
    assert.equal(outbound.mock.callCount(), 0);
    assert.equal(response.status, match === "known" ? 200 : 503);
    assert.equal((await rows()).length, match === "known" ? 2 : 0);
  });
}
void test("with reports off, known one-click and button stops save locally without forwarding", async (t) => {
  const alerts = t.mock.method(console, "error", () => {});
  await member();
  await insert();
  process.env["EGGHEAD_OLD_MAIL_FORWARD"] = "true";
  const accepted = t.mock.fn(async () => true);
  await sequence([request(path, one), request(path, "stop=1", origin)], async (req) => {
    await pool.query("DELETE FROM egghead_MarketingOptOut WHERE kind<>'key'");
    assert.equal((await oldMail(req, { ...service, forward: accepted })).status, 200);
    assert.deepEqual(
      (await rows()).map((r) => r.identifier),
      [address, contact],
    );
    assert.equal(accepted.mock.callCount(), 0);
  });
  assert.deepEqual(
    alerts.mock.calls.map((c) => c.arguments),
    Array(2).fill(["old_mail_failed count=1 alert=old-mail-reports"]),
  );
});
void test("a moved address without a contact sends browsers to the form and retries a failed forward", async () => {
  await insert(null);
  await release();
  assert.equal((await visit(path)).headers.get("location"), direct);
  assert.equal((await visit(path, "stop=1", origin)).headers.get("location"), direct);
  process.env["EGGHEAD_OLD_MAIL_FORWARD"] = "true";
  process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = "true";
  assert.equal(
    (await oldMail(request(path, one), { ...service, forward: async () => false })).status,
    503,
  );
  assert.equal((await rows()).length, 0);
});
const arrival = (user: string, when: string, state = "done") =>
  pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES ('arrival',?,REPEAT('e',64),?,?,?)",
    [user, block, state, when],
  );
for (const when of ["2026-01-31 23:59:59.999", "2026-02-01 00:00:00.000"])
  void test(`a reader who moved in by delivery keeps the address stop (arrival ${when})`, async () => {
    await insert();
    await pool.execute("INSERT INTO egghead_User VALUES('reader',?,NULL)", [email]);
    await arrival("reader", when);
    assert.equal((await visit(path, one)).status, 200);
    assert.deepEqual(
      (await rows()).map((r) => r.identifier),
      [address, contact],
    );
  });
void test("an unreadable delivery time keeps any recorded arrival in scope", async () => {
  const undated = Buffer.alloc(24).toString("base64url");
  assert.equal(deliveryMonth(undated), "unknown");
  await db.insert(deliveryLinks).values(deliveryRow(undated, contact, block, address, true));
  await arrival("other", "2025-01-01 00:00:00", "moved_back");
  assert.equal((await visit("/unsubscribe/" + undated, one)).status, 200);
  assert.deepEqual(
    (await rows()).map((r) => r.identifier),
    [contact],
  );
});
void test("an old link keeps only the contact stop when another member arrived after the mail", async () => {
  await insert();
  await pool.execute("INSERT INTO egghead_User VALUES('other',?,NULL)", [email]);
  await arrival("other", "2026-02-01 00:00:00.001");
  await sequence(["done", "stripe_pending", "released", "moved_back"], async (state) => {
    await pool.execute("UPDATE egghead_MemberEmailChange SET state=?", [state]);
    assert.equal((await visit(path, one)).status, 200);
    await db.transaction((tx) => copyAtSignup(tx, "other", email));
    assert.deepEqual(
      (await rows()).map((r) => r.identifier),
      [contact],
      state,
    );
    await pool.query("DELETE FROM egghead_MarketingOptOut WHERE kind<>'key'");
  });
  await pool.query("DELETE FROM egghead_MarketingDeliveryLink");
  await insert(null);
  assert.equal((await visit(path)).headers.get("location"), direct);
  assert.equal((await visit(path, one)).status, 503);
  assert.equal((await rows()).length, 0);
});
void test("a direct link to a missing member or conflicting links stop only the contact", async () => {
  await insert();
  await pool.execute("INSERT INTO egghead_User VALUES('other',?,NULL)", [email]);
  await pool.execute(
    "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('link','event','contact',?,'operator-link',NOW()),('owner','event','user','gone','operator-link',NOW())",
    [contact],
  );
  const stop = async () => {
    assert.equal((await visit(path, one)).status, 200);
    assert.deepEqual(
      (await rows()).filter((r) => r.source.startsWith("old-mail")).map((r) => r.identifier),
      [contact],
    );
  };
  await stop();
  await pool.query("DELETE FROM egghead_MarketingOptOut WHERE source='old-mail-contact'");
  await pool.query(
    "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('other','event','user','other','operator-link',NOW())",
  );
  await stop();
});
void test("a lifted member and a member at a new address stop only the contact, including by direct link", async () => {
  await insert();
  await member();
  await pool.execute(
    "INSERT INTO egghead_ErasureSuppression(hmac,source,liftedAt) VALUES (?,'confirmed_erasure',NOW(3))",
    [block],
  );
  const stop = async (expected: boolean) => {
    await pool.query("DELETE FROM egghead_MarketingOptOut WHERE source='old-mail-contact'");
    assert.equal((await visit(path, one)).status, 200);
    assert.deepEqual(
      (await rows()).filter((r) => r.source.startsWith("old-mail")).map((r) => r.identifier),
      expected ? [contact] : [],
    );
  };
  await stop(true);
  await pool.query("UPDATE egghead_ErasureSuppression SET reErasedAt=NOW(3)");
  await stop(false);
  await pool.query("UPDATE egghead_User SET email='moved@example.invalid'");
  await stop(true);
  await pool.query("UPDATE egghead_User SET legacyContactId=NULL");
  await pool.execute(
    "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId) VALUES ('link','event','contact',?,'operator-link',NOW(),NULL),('owner','event','user','member','operator-link',NOW(),'copy')",
    [contact],
  );
  await stop(false);
  await pool.query("UPDATE egghead_MarketingOptOut SET originalId=NULL");
  await stop(true);
  await pool.execute("INSERT INTO egghead_User VALUES('another','another@example.invalid',?)", [
    contact,
  ]);
  await stop(false);
  await pool.query("DELETE FROM egghead_User WHERE id='another'");
  await pool.execute(
    "INSERT INTO egghead_ErasureSuppression(hmac,source) VALUES (?,'confirmed_erasure')",
    [await suppressionHmac("moved@example.invalid", blockKey)],
  );
  await stop(false);
});
void test("a refreshed mailing can withdraw address agreement once and reseals the same contact", async () => {
  const line = (same: string) =>
    [id, contact, "", "2026-02-01", "newsletter1", block, address, same, "1"].join("\t") + "\n";
  const load = (same: string, apply = true) =>
    loadDeliveries(db, line(same), "2026-01-01", apply, exportTimes);
  await load("1");
  await member();
  const prior = (await maps())[0]?.sealedContact;
  await assert.rejects(load("-"));
  assert.equal((await load("0", false)).pending, 1);
  assert.equal((await maps())[0]?.sealedContact, prior);
  assert.equal((await load("0")).written, 1);
  assert.notEqual((await maps())[0]?.sealedContact, prior);
  assert.equal((await load("0")).pending, 0);
  await assert.rejects(load("1"));
  await visit(path, one);
  assert.deepEqual(
    (await rows()).map((r) => r.identifier),
    [contact],
  );
});
void test("a deadlock retries the whole local stop and gives up with 503", async () => {
  await insert();
  await member();
  let attempts = 0;
  const retry = oldMailStops(() => ({
    transaction: async (work, config) => {
      attempts++;
      if (attempts < 3) throw Object.assign(new Error(), { cause: { errno: 1213 } });
      return getMarketingListDatabase().transaction(work, config);
    },
  }));
  assert.equal((await oldMail(request(path, one), { ...service, ...retry })).status, 200);
  assert.equal(attempts, 3);
  assert.equal((await rows()).length, 2);
  const stuck = oldMailStops(() => ({
    transaction: async () => {
      throw Object.assign(new Error(), { errno: 1213 });
    },
  }));
  assert.equal((await oldMail(request(path, one), { ...service, ...stuck })).status, 503);
});

void test("lifted addresses stay out of the list, a known member can still forward their stop", async () => {
  await member();
  await insert();
  await pool.execute(
    "INSERT INTO egghead_ErasureSuppression(hmac,source,liftedAt) VALUES (?,'confirmed_erasure',NOW(3))",
    [block],
  );
  assert.equal((await type("email=" + email)).status, 200);
  assert.deepEqual(await rows(), []);
  process.env["EGGHEAD_OLD_MAIL_FORWARD"] = "true";
  process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = "true";
  let calls = 0;
  assert.equal(
    (
      await oldMail(request(path, one), {
        ...service,
        forward: async () => {
          calls++;
          return true;
        },
      })
    ).status,
    200,
  );
  assert.equal(calls, 1);
  assert.deepEqual(
    (await rows()).map((r) => r.identifier),
    [contact],
  );
});
void test("clicks with canonical or escaped padding lead to the same page", async () => {
  const href = "https://egghead.io/courses";
  const parts = click(href).split("/");
  const token = parts[3] ?? "";
  const padded = token.padEnd(Math.ceil(token.length / 4) * 4, "=");
  assert.ok(padded.endsWith("="));
  await sequence([padded, padded.replaceAll("=", "%3D")], async (value) => {
    parts[3] = value;
    assert.equal((await visit(parts.join("/"))).headers.get("location"), href);
  });
});
