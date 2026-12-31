import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { GET as addressFormPage } from "../apps/web/src/app/unsubscribe/route";
import { sequence } from "./erasure-cb-sequence";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import { sql } from "drizzle-orm";
import mysql from "mysql2/promise";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
import { deliveryLinks } from "../apps/web/src/db/old-mail";
import { markerRow } from "../apps/web/src/marketing/marker";
import { unsubscribePage } from "../apps/web/src/marketing/page-routes";
import { oldMail, addressPage } from "../apps/web/src/old-mail/handler";
import { expiresAt } from "../apps/web/src/old-mail/identity";
import { deliveryMonth, targetKey } from "../apps/web/src/old-mail/links";
import { recentTyped } from "../apps/web/src/old-mail/limits";
import { deliveryRow } from "../apps/web/src/old-mail/lookup";
import { oldMailStops } from "../apps/web/src/old-mail/stops";
import targets from "../apps/web/src/old-mail/targets.json";
import { loadDeliveries, runOldMail } from "./marketing-old-mail";

process.env["EGGHEAD_RUNTIME"] = "local";
const url = process.env["MARKETING_MYSQL_URL"];
if (!url) throw new Error("Use a disposable local marketing_test");
assert.equal(assertLocalDockerDatabaseUrl(url).database, "marketing_test");
const setup = await mysql.createConnection(url);
await setup.query("CREATE DATABASE marketing_old_mail_test");
await setup.end();
const pool = mysql.createPool(new URL("/marketing_old_mail_test", url).href);
const db = drizzle(pool);
after(() => pool.end());
const key = "synthetic-marketing",
  blockKey = "synthetic-block",
  origin = "https://email.egghead.io";
const originKey = "fixture-".repeat(5);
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
  ...oldMailStops(() => db),
  forward: async () => assert.fail("Unexpected forwarding"),
  targets: new Set([...targets, targetKey(outside)]),
};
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
await pool.query(
  "CREATE TABLE egghead_ErasureSuppression (hmac CHAR(64) PRIMARY KEY, liftedAt DATETIME)",
);
await pool.query(
  "CREATE TABLE egghead_MemberEmailChange (id CHAR(36),oldHmac CHAR(64),state VARCHAR(32))",
);
const capturedAt = new Date(Date.now() - 60_000);
await pool.query(
  "CREATE TABLE egghead_LegacyIdentityIndexLock(id INT PRIMARY KEY,suppressionKeyFingerprint CHAR(64),lastErasureAppliedAt BIGINT)",
);
await pool.execute("INSERT INTO egghead_LegacyIdentityIndexLock VALUES(1,?,1)", [
  await suppressionKeyFingerprint(blockKey),
]);
beforeEach(async () => {
  Object.assign(process.env, {
    EGGHEAD_OLD_MAIL_FORWARD_MISSES: "false",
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
  addressPage(
    new Request("https://egghead.io/api/old-mail/address", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: source },
      body,
    }),
    service,
  );
const click = (href: string) =>
  "/e/c/" +
  Buffer.from(JSON.stringify({ email_id: "example", href, internal: "test", link_id: 1 })).toString(
    "base64url",
  ) +
  "/" +
  "a".repeat(64);
const location = async (href: string) => (await visit(click(href))).headers.get("location");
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
    assert.equal((await visit("/unsubscribe/" + value, one)).status, 200);
  });
  assert.equal((await rows()).length, 0);
});
void test("the GET offers a button without a name, scanners cannot submit it, unknown links get a form", async () => {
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
void test("both one-click encodings, escaped padding and retries give the same empty receipt as an unmapped ID", async () => {
  await insert();
  const multi = new FormData();
  multi.set("List-Unsubscribe", "One-Click");
  await sequence(
    [
      await visit(path.replaceAll("=", "%3D"), multi),
      await visit(path, one),
      await visit("/unsubscribe/" + number(3), one),
    ],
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
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NOW())", [block]);
  process.env["EGGHEAD_OLD_MAIL_FORWARD_MISSES"] = "true";
  assert.equal((await visit(path, one)).status, 200);
  assert.equal((await visit(path, "stop=1", origin)).headers.get("location"), direct);
  await pool.query("DELETE FROM egghead_ErasureSuppression");
  t.mock.method(Date, "now", () => expiresAt);
  assert.equal((await visit(path, one)).status, 200);
  assert.equal((await visit(path)).headers.get("location"), direct);
  assert.equal((await rows()).length, 0);
});
void test("a database failure retries and rolls back the earlier contact stop", async () => {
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
void test("the shared limit uses the existing time index and leaves one-click available", async () => {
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
  assert.equal(response.status, 429);
  assert.match(await response.text(), /Please try again/);
  await insert();
  assert.equal((await visit(path, one)).status, 200);
  assert.equal((await rows()).length, 102);
});
void test("load a whole mailing, skip blocked, unsent and unidentifiable rows, and never rebind a delivery", async () => {
  const line = (n: number, who = contact, h = block, a = address, sent = "1") =>
    [number(n), who, "1234", "2026-02-01", "newsletter1", h, a, "1", sent].join("\t") + "\n";
  const load = (input: string, apply = true) =>
    loadDeliveries(db, input, "2026-01-01", apply, capturedAt.getTime());
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NULL)", ["1".repeat(64)]);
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

void test("only whole unknown one-click requests can go to the temporary origin. Failures retry", async () => {
  await insert();
  const unknown = number(4).replaceAll("=", "%3D");
  const unmatched = "/unsubscribe/" + unknown;
  assert.equal((await visit(unmatched, one)).status, 200);
  process.env["EGGHEAD_OLD_MAIL_FORWARD_MISSES"] = "true";
  assert.equal((await visit(path, one)).status, 200);
  assert.equal((await visit("/unsubscribe/12345", one)).status, 200);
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

void test("the CLI pins the whole private file and cutoff and only reports counts", async () => {
  process.env["MARKETING_WRITER_DATABASE_URL"] = new URL("/marketing_old_mail_test", url).href;

  const dir = await mkdtemp("/dev/shm/old-mail-");
  const file = dir + "/test.tsv";
  const input =
    [id, contact, "123", "2026-02-01", "newsletter2", block, address, "1", "1"].join("\t") + "\n";
  const run = async (...args: string[]) => {
    const lines: string[] = [];
    const exit = await runOldMail(
      ["--file", file, "--captured-at", capturedAt.toISOString(), ...args],
      (s) => lines.push(s),
    );
    const output = lines.join("");
    for (const privatePart of [id, contact, email, block, address, file])
      assert.ok(!output.includes(privatePart));
    const result = z
      .object({ plan: z.string().optional(), written: z.number().optional() })
      .parse(JSON.parse(output));
    return { exit, ...result };
  };
  try {
    await writeFile(file, input, { mode: 0o600 });
    const plan = await run();
    assert.equal(plan.exit, 0);
    assert.equal((await maps()).length, 0);
    assert.ok(plan.plan);
    const apply = ["--apply", "--plan", plan.plan];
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
    await pool.query("UPDATE egghead_LegacyIdentityIndexLock SET lastErasureAppliedAt=1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("a missing limit index fails closed without affecting one-click", async () => {
  await pool.query("ALTER TABLE egghead_MarketingOptOut DROP INDEX MarketingOptOut_refused");
  try {
    const response = await type("email=" + email);
    assert.equal(response.status, 503);
    assert.match(await response.text(), /Please try again/);
    assert.equal((await rows()).length, 0);
    await insert();
    assert.equal((await visit(path, one)).status, 200);
  } finally {
    await pool.query(
      "ALTER TABLE egghead_MarketingOptOut ADD INDEX MarketingOptOut_refused(refusedAt,id)",
    );
  }
});

void test("a change recorded before the click cannot stop the new address holder, even without a member", async () => {
  await insert();
  await pool.execute("INSERT INTO egghead_MemberEmailChange VALUES('move',?,'released')", [block]);
  await visit(path, one);
  assert.deepEqual(
    (await rows()).map((r) => r.identifier),
    [contact],
  );
});

void test("all complete sizes can stop, and concurrent submissions leave one open stop per identifier", async () => {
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
