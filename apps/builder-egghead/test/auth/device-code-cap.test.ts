import { getTableName, type SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /oauth/device/code is anonymous. Each call clears a bounded batch of
 * expired, never-approved grants, then refuses (429, no insert) a client past
 * a few open grants, and everyone past a high global ceiling, with its own
 * alarm line. A normal device login is unchanged.
 *
 * The fake table applies the same rules the SQL states; the SQL itself is
 * pinned in "the purge and count SQL" below, so the two can't drift apart.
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
}));

vi.mock("server-only", () => ({}));
vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/mysql2");
  const { deviceVerifications } = await import("../../src/db/schema");
  const sqlOnly = drizzle.mock();
  const now = () => Date.now();
  return {
    db: {
      delete: () => ({
        where: (where: SQL) => ({
          limit: async (limit: number) => {
            h.sql.push(sqlOnly.delete(deviceVerifications).where(where).limit(limit).toSQL());
            if (h.purgeFails) throw new Error("lock wait timeout");
            const doomed = h.grants
              .filter((g) => g.verifiedAt === null && g.expires.getTime() <= now())
              .slice(0, limit);
            h.grants = h.grants.filter((g) => !doomed.includes(g));
            return { rowsAffected: doomed.length };
          },
        }),
      }),
      select: (fields: Parameters<typeof sqlOnly.select>[0]) => ({
        from: () => ({
          where: async (where: SQL) => {
            const query = sqlOnly.select(fields).from(deviceVerifications).where(where).toSQL();
            h.sql.push(query);
            // A LIKE parameter is "<bucket>.%": a prefix match on deviceCode.
            const pattern = query.params.find((p): p is string => typeof p === "string" && p.endsWith(".%"));
            const prefix = pattern?.slice(0, -1);
            return [
              {
                open: h.grants.filter(
                  (g) =>
                    g.verifiedAt === null &&
                    g.expires.getTime() > now() &&
                    (prefix === undefined || g.deviceCode.startsWith(prefix)),
                ).length,
              },
            ];
          },
        }),
      }),
      insert: () => ({
        values: async (values: { deviceCode: string; userCode: string; expires: Date; createdAt?: Date }) => {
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
const openFor = (ip: string, n: number) =>
  Array.from({ length: n }, (_, i) => grant(`${clientBucket(ip)}.open-${ip}-${i}`, minutes(5)));
const request = (ip: string) =>
  new Request("https://builder.test/oauth/device/code", { method: "POST", headers: { "x-real-ip": ip } });
const issuedTo = (ip: string) => h.grants.filter((g) => g.deviceCode.startsWith(`${clientBucket(ip)}.`));

const lines: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("NEXTAUTH_SECRET", "test-auth-secret");
  h.grants = [];
  h.sql = [];
  h.purgeFails = false;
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

  it("caps one client while another still gets a code", async () => {
    h.grants = openFor(IP_A, DEVICE_CODE_PER_CLIENT_CAP);
    const refused = await POST(request(IP_A));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(await refused.json()).toEqual({ error: "too_many_requests" });
    expect(issuedTo(IP_A)).toHaveLength(DEVICE_CODE_PER_CLIENT_CAP);
    expect(lines.join("\n")).toContain('"event":"device-code.cap.client-hit"');
    expect(lines.join("\n")).not.toContain(IP_A);

    const other = await POST(request(IP_B));
    expect(other.status).toBe(200);
    expect(issuedTo(IP_B)).toHaveLength(1);
  });

  it("lets a client hold up to the cap", async () => {
    for (let i = 0; i < DEVICE_CODE_PER_CLIENT_CAP; i++) {
      expect((await POST(request(IP_A))).status).toBe(200);
    }
    expect((await POST(request(IP_A))).status).toBe(429);
    expect(issuedTo(IP_A)).toHaveLength(DEVICE_CODE_PER_CLIENT_CAP);
  });

  it("purges expired, never-approved grants before counting, so they don't hold a client's slots", async () => {
    const bucket = clientBucket(IP_A);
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
    const bucket = clientBucket(IP_A);
    h.grants = Array.from({ length: 10 }, (_, i) => grant(`${bucket}.approved-${i}`, minutes(5), minutes(-1)));
    expect((await POST(request(IP_A))).status).toBe(200);
  });

  it("refuses everyone past the global ceiling, with its alarm line and no insert", async () => {
    h.grants = Array.from({ length: DEVICE_CODE_GLOBAL_CAP }, (_, i) => grant(`legacy-open-${i}`, minutes(5)));
    const res = await POST(request(IP_B));
    expect(res.status).toBe(429);
    expect(h.grants).toHaveLength(DEVICE_CODE_GLOBAL_CAP);
    expect(lines.join("\n")).toContain(
      JSON.stringify({ event: "device-code.cap.global-hit", open: DEVICE_CODE_GLOBAL_CAP, cap: DEVICE_CODE_GLOBAL_CAP }),
    );
    expect(DEVICE_CODE_GLOBAL_CAP).toBeGreaterThan(DEVICE_CODE_PER_CLIENT_CAP * 100);
  });

  it("still issues a code when the purge fails, and logs that it failed", async () => {
    h.purgeFails = true;
    const res = await POST(request(IP_A));
    expect(res.status).toBe(200);
    expect(h.grants).toHaveLength(1);
    expect(lines.join("\n")).toContain("device-code.purge-failed");
  });

  it("reads the client as Vercel reports it", () => {
    const headers = (init: Record<string, string>) => new Headers(init);
    expect(clientAddress(headers({ "x-real-ip": IP_A, "x-forwarded-for": IP_B }))).toBe(IP_A);
    expect(clientAddress(headers({ "x-forwarded-for": ` ${IP_B}, 10.0.0.1` }))).toBe(IP_B);
    expect(clientAddress(headers({}))).toBe("unknown");
  });

  it("buckets are keyed: stable per address and secret, different across either", () => {
    const a = clientBucket(IP_A);
    expect(clientBucket(IP_A)).toBe(a);
    expect(clientBucket(IP_B)).not.toBe(a);
    vi.stubEnv("NEXTAUTH_SECRET", "another-secret");
    expect(clientBucket(IP_A)).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it("the purge and count SQL say exactly that", async () => {
    await POST(request(IP_A));
    const [purge, global, client] = h.sql;
    const col = (name: string) => `\`${T}\`.\`${name}\``;
    expect(purge?.sql).toBe(
      `delete from \`${T}\` where (${col("verifiedAt")} is null and ${col("expires")} <= ?) limit ?`,
    );
    expect(purge?.params).toEqual([expect.anything(), DEVICE_CODE_PURGE_BATCH]);
    expect(global?.sql).toBe(
      `select count(*) from \`${T}\` where (${col("verifiedAt")} is null and ${col("expires")} > ?)`,
    );
    expect(client?.sql).toBe(
      `select count(*) from \`${T}\` where ((${col("verifiedAt")} is null and ${col("expires")} > ?) and ${col("deviceCode")} like ?)`,
    );
    expect(client?.params[1]).toBe(`${clientBucket(IP_A)}.%`);
  });
});
