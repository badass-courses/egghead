import { getTableName, type SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /oauth/device/code is anonymous. Each call clears a bounded batch of
 * expired, never-approved grants, inserts its own grant, then counts with that
 * grant included: past the per-client cap or the global ceiling it withdraws
 * its own grant and answers 429. A normal device login is unchanged.
 *
 * The fake table applies the same rules the SQL states (the SQL itself is
 * pinned in "the SQL says exactly that" below), and every operation yields
 * first, so concurrent calls interleave the way overlapping requests do.
 */

type Grant = {
  deviceCode: string;
  userCode: string;
  expires: Date;
  createdAt: Date | null;
  verifiedAt: Date | null;
  verifiedByUserId: string | null;
};

const h = vi.hoisted(() => ({
  grants: [] as {
    deviceCode: string;
    userCode: string;
    expires: Date;
    createdAt: Date | null;
    verifiedAt: Date | null;
    verifiedByUserId: string | null;
  }[],
  sql: [] as { sql: string; params: unknown[] }[],
  purgeFails: false,
  withdrawFails: false,
  countFails: null as "client" | "global" | null,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/mysql2");
  const { deviceVerifications } = await import("../../src/db/schema");
  const sqlOnly = drizzle.mock();
  const now = () => Date.now();
  // Real timers: only Date is faked, so this lets other calls run in between.
  const yieldTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    db: {
      delete: () => ({
        where: (where: SQL) => {
          const withdraw = sqlOnly.delete(deviceVerifications).where(where).toSQL();
          if (/`deviceCode` = \?$/.test(withdraw.sql)) {
            h.sql.push(withdraw);
            const [code] = withdraw.params;
            return (async () => {
              await yieldTurn();
              if (h.withdrawFails) throw new Error("connection reset");
              h.grants = h.grants.filter((g) => g.deviceCode !== code);
            })();
          }
          return {
            limit: async (limit: number) => {
              h.sql.push(sqlOnly.delete(deviceVerifications).where(where).limit(limit).toSQL());
              await yieldTurn();
              if (h.purgeFails) throw new Error("lock wait timeout");
              const doomed = h.grants
                .filter((g) => g.verifiedAt === null && g.expires.getTime() <= now())
                .slice(0, limit);
              h.grants = h.grants.filter((g) => !doomed.includes(g));
              return { rowsAffected: doomed.length };
            },
          };
        },
      }),
      select: (fields: Parameters<typeof sqlOnly.select>[0]) => ({
        from: (source: Parameters<ReturnType<typeof sqlOnly.select>["from"]>[0]) => {
          const isOpen = (g: Grant) => g.verifiedAt === null && g.expires.getTime() > now();
          if (source !== deviceVerifications) {
            // The global load: a select from the per-bucket subquery. Each
            // bucket (the code up to its first dot) counts at most the cap.
            const query = sqlOnly.select(fields).from(source).toSQL();
            h.sql.push(query);
            return (async () => {
              await yieldTurn();
              if (h.countFails === "global") throw new Error("global count timed out");
              const perBucket = new Map<string, number>();
              for (const g of h.grants.filter(isOpen)) {
                const bucket = g.deviceCode.split(".")[0] ?? g.deviceCode;
                perBucket.set(bucket, (perBucket.get(bucket) ?? 0) + 1);
              }
              const cap = 5; // DEVICE_CODE_PER_CLIENT_CAP; asserted in the SQL test
              return [{ load: [...perBucket.values()].reduce((sum, n) => sum + Math.min(n, cap), 0) }];
            })();
          }
          return {
            // One client's count: a LIKE "<bucket>.%" prefix match on deviceCode.
            where: async (where: SQL) => {
              const query = sqlOnly.select(fields).from(deviceVerifications).where(where).toSQL();
              h.sql.push(query);
              await yieldTurn();
              if (h.countFails === "client") throw new Error("client count timed out");
              const pattern = query.params.find((p): p is string => typeof p === "string" && p.endsWith(".%"));
              const prefix = pattern?.slice(0, -1) ?? "";
              return [{ open: h.grants.filter((g) => isOpen(g) && g.deviceCode.startsWith(prefix)).length }];
            },
          };
        },
      }),
      insert: () => ({
        values: async (values: { deviceCode: string; userCode: string; expires: Date; createdAt?: Date }) => {
          await yieldTurn();
          h.grants.push({
            deviceCode: values.deviceCode,
            userCode: values.userCode,
            expires: values.expires,
            createdAt: values.createdAt ?? null,
            verifiedAt: null,
            verifiedByUserId: null,
          });
        },
      }),
      query: {
        deviceVerifications: {
          findFirst: async ({ where }: { where: SQL }) => {
            const [code] = sqlOnly.select().from(deviceVerifications).where(where).toSQL().params;
            return h.grants.find((g) => g.deviceCode === code);
          },
        },
      },
    },
  };
});

import { deviceVerifications } from "../../src/db/schema";
import { POST } from "../../src/app/oauth/device/code/route";
import {
  DEVICE_CODE_GLOBAL_CAP,
  DEVICE_CODE_PER_CLIENT_CAP,
  DEVICE_CODE_PURGE_BATCH,
  clientAddress,
  clientBucket,
  clientNetwork,
} from "../../src/server/device-code-issuance";
import { DEVICE_GRANT_TTL_SECONDS } from "../../src/server/device-token-policy";

const NOW = new Date("2026-12-15T18:00:00.000Z");
const T = getTableName(deviceVerifications);
const IP_A = "203.0.113.7";
const IP_B = "198.51.100.23";
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const grant = (code: string, expires: Date, verifiedAt: Date | null = null): Grant => ({
  deviceCode: code,
  userCode: `user-${code}`,
  expires,
  createdAt: null,
  verifiedAt,
  verifiedByUserId: verifiedAt ? "editor_1" : null,
});
const bucketOf = (ip: string) => {
  const bucket = clientBucket(ip);
  if (!bucket) throw new Error("NEXTAUTH_SECRET is stubbed in beforeEach");
  return bucket;
};
const openFor = (ip: string, n: number) =>
  Array.from({ length: n }, (_, i) => grant(`${bucketOf(ip)}.open-${ip}-${i}`, minutes(5)));
const legacyOpen = (n: number) => Array.from({ length: n }, (_, i) => grant(`legacy-open-${i}`, minutes(5)));
const request = (ip: string) =>
  new Request("https://builder.test/oauth/device/code", { method: "POST", headers: { "x-real-ip": ip } });
const issuedTo = (ip: string) => h.grants.filter((g) => g.deviceCode.startsWith(`${bucketOf(ip)}.`));

const lines: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("NEXTAUTH_SECRET", "test-auth-secret");
  h.grants = [];
  h.sql = [];
  h.purgeFails = false;
  h.withdrawFails = false;
  h.countFails = null;
  lines.length = 0;
  for (const level of ["warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("device code issuance", () => {
  it("issues a code as before: one new grant, the device-flow response, no-store", async () => {
    const res = await POST(request(IP_A));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body: unknown = await res.json();
    expect(body).toMatchObject({ expires_in: DEVICE_GRANT_TTL_SECONDS, interval: 5 });
    expect(DEVICE_GRANT_TTL_SECONDS).toBe(600);
    expect(h.grants).toHaveLength(1);
    const [issued] = h.grants;
    expect(body).toMatchObject({ device_code: issued?.deviceCode, user_code: issued?.userCode });
    expect(issued?.deviceCode).toMatch(/^[0-9a-f]{16}\.[0-9a-f-]{36}$/);
    expect(issued?.deviceCode.length).toBeLessThanOrEqual(191);
    expect(issued?.expires.getTime()).toBe(NOW.getTime() + DEVICE_GRANT_TTL_SECONDS * 1000);
  });

  it("caps one client, leaving no row for the refused call, while another still gets a code", async () => {
    h.grants = openFor(IP_A, DEVICE_CODE_PER_CLIENT_CAP);
    const refused = await POST(request(IP_A));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(await refused.json()).toEqual({ error: "too_many_requests" });
    expect(h.grants).toEqual(openFor(IP_A, DEVICE_CODE_PER_CLIENT_CAP));
    expect(lines.join("\n")).toContain('"event":"device-code.cap.client-hit"');
    expect(lines.join("\n")).not.toContain(IP_A);

    const other = await POST(request(IP_B));
    expect(other.status).toBe(200);
    expect(issuedTo(IP_B)).toHaveLength(1);
  });

  it("lets a client hold exactly up to the cap", async () => {
    for (let i = 0; i < DEVICE_CODE_PER_CLIENT_CAP; i++) {
      expect((await POST(request(IP_A))).status).toBe(200);
    }
    expect((await POST(request(IP_A))).status).toBe(429);
    expect(issuedTo(IP_A)).toHaveLength(DEVICE_CODE_PER_CLIENT_CAP);
  });

  it("a concurrent burst from one client refuses itself: at most the cap survives, refused calls leave no row, and no global lockout", async () => {
    const burst = 60;
    const responses = await Promise.all(Array.from({ length: burst }, () => POST(request(IP_A))));
    const issued = responses.filter((r) => r.status === 200);
    expect(responses.every((r) => r.status === 200 || r.status === 429)).toBe(true);
    expect(issued.length).toBeLessThanOrEqual(DEVICE_CODE_PER_CLIENT_CAP);
    // Every row left belongs to a call that got its code; refused calls left none.
    expect(h.grants).toHaveLength(issued.length);
    const codes = await Promise.all(issued.map(async (r) => Reflect.get(await r.json(), "device_code")));
    expect(new Set(h.grants.map((g) => g.deviceCode))).toEqual(new Set(codes));
    expect(lines.join("\n")).not.toContain("device-code.cap.global-hit");

    expect((await POST(request(IP_B))).status).toBe(200);
  });

  it("a burst near the global ceiling doesn't lock other clients out once it settles", async () => {
    h.grants = legacyOpen(DEVICE_CODE_GLOBAL_CAP - 10);
    await Promise.all(Array.from({ length: 60 }, () => POST(request(IP_A))));
    expect(issuedTo(IP_A).length).toBeLessThanOrEqual(DEVICE_CODE_PER_CLIENT_CAP);
    expect((await POST(request(IP_B))).status).toBe(200);
  });

  it("a request from another client mid-burst still gets a code, with no global alarm, even near the ceiling", async () => {
    // 990 old single-code buckets count 990; a 60-call burst from A counts at
    // most 5 toward the ceiling even while all 60 of its rows are in flight.
    h.grants = legacyOpen(DEVICE_CODE_GLOBAL_CAP - 10);
    const calls = Array.from({ length: 60 }, () => request(IP_A));
    calls.splice(30, 0, request(IP_B));
    const responses = await Promise.all(calls.map((r) => POST(r)));
    expect(responses[30]?.status).toBe(200);
    expect(issuedTo(IP_B)).toHaveLength(1);
    expect(issuedTo(IP_A).length).toBeLessThanOrEqual(DEVICE_CODE_PER_CLIENT_CAP);
    expect(lines.join("\n")).not.toContain("device-code.cap.global-hit");
  });

  it.each(["client", "global"] as const)(
    "withdraws its own grant and fails when the %s count throws after the insert",
    async (which) => {
      h.grants = legacyOpen(3);
      h.countFails = which;
      await expect(POST(request(IP_A))).rejects.toThrow(`${which} count timed out`);
      expect(h.grants).toEqual(legacyOpen(3));
    },
  );

  it("refuses with 429 when its own withdrawal fails, logs it, and the row keeps its original expiry", async () => {
    h.grants = openFor(IP_A, DEVICE_CODE_PER_CLIENT_CAP);
    h.withdrawFails = true;
    const res = await POST(request(IP_A));
    expect(res.status).toBe(429);
    expect(lines.join("\n")).toContain('"event":"device-code.withdraw-failed","message":"connection reset"');
    const stranded = issuedTo(IP_A).filter((g) => !g.deviceCode.includes(".open-"));
    expect(stranded).toHaveLength(1);
    expect(stranded[0]?.expires.getTime()).toBe(NOW.getTime() + DEVICE_GRANT_TTL_SECONDS * 1000);
  });

  it("purges expired, never-approved grants before counting, so they don't hold a client's slots", async () => {
    const bucket = bucketOf(IP_A);
    h.grants = [
      ...Array.from({ length: DEVICE_CODE_PER_CLIENT_CAP }, (_, i) => grant(`${bucket}.dead-${i}`, minutes(-1))),
      grant(`${bucket}.expired-exactly-now`, NOW),
      grant("expired-but-approved", minutes(-1), minutes(-5)),
      grant("live-approved", minutes(5), minutes(-1)),
    ];
    const res = await POST(request(IP_A));
    expect(res.status).toBe(200);
    expect(h.grants.map((g) => g.deviceCode).filter((c) => !c.match(/\.[0-9a-f-]{36}$/))).toEqual([
      "expired-but-approved",
      "live-approved",
    ]);
  });

  it("purges at most one batch per call", async () => {
    h.grants = Array.from({ length: DEVICE_CODE_PURGE_BATCH + 25 }, (_, i) => grant(`dead-${i}`, minutes(-1)));
    await POST(request(IP_A));
    expect(h.grants.filter((g) => g.deviceCode.startsWith("dead-"))).toHaveLength(25);
  });

  it("approved grants don't count toward a client's cap", async () => {
    const bucket = bucketOf(IP_A);
    h.grants = Array.from({ length: 10 }, (_, i) => grant(`${bucket}.approved-${i}`, minutes(5), minutes(-1)));
    expect((await POST(request(IP_A))).status).toBe(200);
  });

  it("refuses past the global ceiling with its alarm line, leaving no row", async () => {
    h.grants = legacyOpen(DEVICE_CODE_GLOBAL_CAP);
    const res = await POST(request(IP_B));
    expect(res.status).toBe(429);
    expect(h.grants).toEqual(legacyOpen(DEVICE_CODE_GLOBAL_CAP));
    expect(lines.join("\n")).toContain(
      JSON.stringify({ event: "device-code.cap.global-hit", open: DEVICE_CODE_GLOBAL_CAP + 1, cap: DEVICE_CODE_GLOBAL_CAP }),
    );
    expect(DEVICE_CODE_GLOBAL_CAP).toBeGreaterThan(DEVICE_CODE_PER_CLIENT_CAP * 100);
  });

  it("issues the last slot under the global ceiling", async () => {
    h.grants = legacyOpen(DEVICE_CODE_GLOBAL_CAP - 1);
    expect((await POST(request(IP_B))).status).toBe(200);
    expect(h.grants).toHaveLength(DEVICE_CODE_GLOBAL_CAP);
  });

  it("still issues a code when the purge fails, and logs that it failed", async () => {
    h.purgeFails = true;
    const res = await POST(request(IP_A));
    expect(res.status).toBe(200);
    expect(h.grants).toHaveLength(1);
    expect(lines.join("\n")).toContain("device-code.purge-failed");
  });

  it("refuses with 500 and a logged event when NEXTAUTH_SECRET is missing, with no public fallback key", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "");
    expect(clientBucket(IP_A)).toBeNull();
    const res = await POST(request(IP_A));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "server_error" });
    expect(h.grants).toHaveLength(0);
    expect(h.sql).toHaveLength(0);
    expect(lines.join("\n")).toContain('"event":"device-code.bucket-key-missing"');
  });

  it("reads the client as Vercel reports it", () => {
    const headers = (init: Record<string, string>) => new Headers(init);
    expect(clientAddress(headers({ "x-real-ip": IP_A, "x-forwarded-for": IP_B }))).toBe(IP_A);
    expect(clientAddress(headers({ "x-forwarded-for": ` ${IP_B}, 10.0.0.1` }))).toBe(IP_B);
    expect(clientAddress(headers({}))).toBe("unknown");
  });

  it("counts IPv6 clients by their /64, IPv4-mapped as IPv4, IPv4 per address", () => {
    // One /64, compressed and expanded, any host part.
    const net = "2001:0db8:0000:0042::/64";
    for (const address of [
      "2001:db8:0:42::1",
      "2001:db8:0:42:ffff:ffff:ffff:fffe",
      "2001:0DB8:0000:0042:0000:0000:0000:0001",
      "2001:db8:0:42:0:0:0:9",
      "[2001:db8:0:42::7]",
      "2001:db8:0:42::7%eth0",
    ]) {
      expect(clientNetwork(address)).toBe(net);
    }
    expect(clientNetwork("2001:db8:0:43::1")).toBe("2001:0db8:0000:0043::/64");
    expect(clientNetwork("::1")).toBe("0000:0000:0000:0000::/64");
    expect(clientNetwork("2001:db8::")).toBe("2001:0db8:0000:0000::/64");
    // IPv4-mapped, dotted or hex tail, equals the IPv4 address.
    expect(clientNetwork("::ffff:203.0.113.7")).toBe(IP_A);
    expect(clientNetwork("::FFFF:cb00:7107")).toBe(IP_A);
    expect(clientNetwork("0:0:0:0:0:ffff:203.0.113.7")).toBe(IP_A);
    // IPv4 stays per address.
    expect(clientNetwork(IP_A)).toBe(IP_A);
    expect(clientNetwork("203.0.113.8")).toBe("203.0.113.8");
    // Anything else is kept as given, so it still has one stable bucket.
    for (const garbage of ["unknown", "not-an-ip", "", "2001:db8:::1", "999.1.1.1"]) {
      expect(clientNetwork(garbage)).toBe(garbage);
    }
  });

  it("buckets follow the network: one /64 shares a bucket, IPv4-mapped equals IPv4, garbage is stable", () => {
    expect(bucketOf("2001:db8:0:42::1")).toBe(bucketOf("2001:0db8:0000:0042:abcd:0000:0000:0001"));
    expect(bucketOf("2001:db8:0:42::1")).not.toBe(bucketOf("2001:db8:0:43::1"));
    expect(bucketOf("::ffff:203.0.113.7")).toBe(bucketOf(IP_A));
    expect(bucketOf(IP_A)).not.toBe(bucketOf("203.0.113.8"));
    expect(bucketOf("garbage!")).toBe(bucketOf("garbage!"));
    expect(bucketOf("garbage!")).toMatch(/^[0-9a-f]{16}$/);
  });

  it("one IPv6 host spreading over 200 addresses in its /64 still holds at most the cap", async () => {
    const addresses = Array.from({ length: 200 }, (_, i) => `2001:db8:0:42::${(i + 1).toString(16)}`);
    const responses = await Promise.all(addresses.map((ip) => POST(request(ip))));
    expect(responses.filter((r) => r.status === 200).length).toBeLessThanOrEqual(DEVICE_CODE_PER_CLIENT_CAP);
    expect(h.grants.length).toBeLessThanOrEqual(DEVICE_CODE_PER_CLIENT_CAP);
    expect((await POST(request("2001:db8:0:43::1"))).status).toBe(200);
  });

  it("buckets are keyed: stable per address and secret, different across either", () => {
    const a = bucketOf(IP_A);
    expect(bucketOf(IP_A)).toBe(a);
    expect(bucketOf(IP_B)).not.toBe(a);
    vi.stubEnv("NEXTAUTH_SECRET", "another-secret");
    expect(bucketOf(IP_A)).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it("the SQL says exactly that: purge, client count, global count, and withdraw", async () => {
    await POST(request(IP_A));
    const col = (name: string) => `\`${T}\`.\`${name}\``;
    const [purge, client, global] = h.sql;
    expect(purge?.sql).toBe(
      `delete from \`${T}\` where (${col("verifiedAt")} is null and ${col("expires")} <= ?) limit ?`,
    );
    expect(purge?.params).toEqual([expect.anything(), DEVICE_CODE_PURGE_BATCH]);
    expect(client?.sql).toBe(
      `select count(*) from \`${T}\` where ((${col("verifiedAt")} is null and ${col("expires")} > ?) and ${col("deviceCode")} like ?)`,
    );
    expect(client?.params[1]).toBe(`${bucketOf(IP_A)}.%`);
    // Each bucket (the code up to its first dot; all of an old UUID code)
    // counts at most the per-client cap toward the global ceiling.
    expect(global?.sql).toBe(
      "select COALESCE(SUM(LEAST(`open`, ?)), 0) from (" +
        "select SUBSTRING_INDEX(`deviceCode`, '.', 1) as `bucket`, count(*) as `open` " +
        `from \`${T}\` where (${col("verifiedAt")} is null and ${col("expires")} > ?) ` +
        `group by SUBSTRING_INDEX(${col("deviceCode")}, '.', 1)) \`per_bucket\``,
    );
    expect(global?.params[0]).toBe(DEVICE_CODE_PER_CLIENT_CAP);
    expect(DEVICE_CODE_PER_CLIENT_CAP).toBe(5); // the fake's per-bucket cap

    h.sql = [];
    h.grants = openFor(IP_A, DEVICE_CODE_PER_CLIENT_CAP);
    await POST(request(IP_A));
    const withdraw = h.sql.at(-1);
    expect(withdraw?.sql).toBe(`delete from \`${T}\` where ${col("deviceCode")} = ?`);
    expect(withdraw?.params[0]).toMatch(new RegExp(`^${bucketOf(IP_A)}\\.`));
  });
});
