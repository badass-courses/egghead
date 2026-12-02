import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import mysql, { type Connection } from "mysql2/promise";
import { suppressionHmac } from "@egghead/core/erasure-suppression";

// Run the actual db/index.ts, Drizzle driver and published CourseBuilder adapter.
// Only env/Stripe/PlanetScale transport are substituted. In CI the transport
// executes the emitted SQL on the preceding web wiring step's disposable DB.
const driver = vi.hoisted(() => ({
  lifted: false,
  restore: (): void => {},
  queries: new Array<string>(),
  execute: async (
    _sql: string,
    _params: readonly unknown[],
    _array: boolean,
  ): Promise<{ rows: unknown[]; rowsAffected: number; insertId: string }> => {
    throw new Error("Transport not prepared");
  },
}));
vi.mock("@/env.mjs", () => ({
  env: { DATABASE_URL: "https://unused.example.test" },
}));
vi.mock("@/coursebuilder/stripe-provider", () => ({ stripeProvider: {} }));
vi.mock("@planetscale/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@planetscale/database")>();
  const descriptor = Object.getOwnPropertyDescriptor(
    actual.Client.prototype,
    "execute",
  );
  if (!descriptor) throw new Error("Missing external SQL transport");
  Object.defineProperty(actual.Client.prototype, "execute", {
    ...descriptor,
    value: async (
      sql: string,
      params: readonly unknown[] = [],
      options?: { as?: string },
    ) => {
      driver.queries.push(sql);
      const result = await driver.execute(sql, params, options?.as === "array");
      return {
        ...result,
        headers: [],
        types: {},
        fields: [],
        size: result.rows.length,
        statement: sql,
        time: 0,
      };
    },
  });
  driver.restore = () => {
    Object.defineProperty(actual.Client.prototype, "execute", descriptor);
  };
  return actual;
});
const EMAIL = "builder-returned@example.test";
const KEY = "synthetic-builder-adapter-key";
const rawUrl = process.env["ERASURE_BUILDER_MYSQL_URL"];
let connection: Connection | undefined;
let digest = "";

beforeAll(async () => {
  digest = await suppressionHmac(EMAIL, KEY);
  if (rawUrl) {
    const url = new URL(rawUrl);
    if (
      !["127.0.0.1", "localhost"].includes(url.hostname) ||
      url.protocol !== "mysql:" ||
      url.pathname !== "/erasure_wiring_test"
    )
      throw new Error("Only the owned loopback wiring fixture is permitted");
    connection = await mysql.createConnection(rawUrl);
    const [markers] = await connection.query(
      "SELECT hmac FROM egghead_ErasureSuppression WHERE source = ?",
      ["wiring_fixture"],
    );
    if (!Array.isArray(markers) || markers.length !== 1)
      throw new Error("Missing native wiring fixture marker");
    await connection.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, ?)",
      [digest, "builder_fixture"],
    );
    await connection.execute(
      "INSERT INTO egghead_User (id, email) VALUES (?, ?)",
      ["synthetic-builder-returned", EMAIL],
    );
  }
  driver.execute = async (sql, params, array) => {
    if (connection) {
      const [rows] = await connection.query(
        { sql, rowsAsArray: array, dateStrings: true },
        [...params],
      );
      return Array.isArray(rows)
        ? { rows, rowsAffected: 0, insertId: "0" }
        : {
            rows: [],
            rowsAffected: rows.affectedRows,
            insertId: String(rows.insertId),
          };
    }
    if (sql.includes("from `egghead_ErasureSuppression`"))
      return {
        rows: driver.lifted && sql.includes("is null") ? [] : [[digest]],
        rowsAffected: 0,
        insertId: "0",
      };
    if (sql.includes("from `egghead_User`")) {
      const row = {
        id: "synthetic-builder-returned",
        email: EMAIL,
        name: "Synthetic",
        role: "user",
        emailVerified: null,
        image: null,
        fields: "{}",
        createdAt: "2026-11-01 00:00:00",
      };
      const projection = sql.slice(7, sql.indexOf(" from "));
      return {
        rows: [
          projection.split(", ").map((column) => {
            const name = [...column.matchAll(/`([^`]+)`/g)].at(-1)?.[1];
            return name ? Reflect.get(row, name) : null;
          }),
        ],
        rowsAffected: 0,
        insertId: "0",
      };
    }
    throw new Error("Unexpected synthetic SQL");
  };
});
beforeEach(async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_NAME", "egghead");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", KEY);
  vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", "true");
  driver.lifted = false;
  driver.queries.length = 0;
  if (connection)
    await connection.execute(
      "UPDATE egghead_ErasureSuppression SET liftedAt = NULL WHERE hmac = ?",
      [digest],
    );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await connection?.end();
  driver.restore();
});
async function lift() {
  driver.lifted = true;
  if (connection)
    await connection.execute(
      "UPDATE egghead_ErasureSuppression SET liftedAt = ? WHERE hmac = ?",
      [new Date("2026-11-01"), digest],
    );
}

it.each([false, true])(
  "real builder SDK adapter refuses the tombstone with lifted=%s and emits no lift-filtered token query",
  async (lifted) => {
    if (lifted) await lift();
    const { courseBuilderAdapter } = await import("@/db");
    await expect(
      courseBuilderAdapter.createVerificationToken({
        identifier: EMAIL,
        token: "synthetic-blocked",
        expires: new Date("2030-01-01"),
      }),
    ).rejects.toThrow("verification refused");
    expect(driver.queries).toHaveLength(1);
    expect(driver.queries[0]).toContain("egghead_ErasureSuppression");
    expect(driver.queries[0]).not.toContain("is null");
  },
);
it("real builder account lookups/finds permit a lifted returning buyer, never an active tombstone", async () => {
  const { courseBuilderAdapter } = await import("@/db");
  await expect(courseBuilderAdapter.getUserByEmail?.(EMAIL)).rejects.toThrow(
    "identity operation refused",
  );
  await expect(courseBuilderAdapter.findOrCreateUser(EMAIL)).rejects.toThrow(
    "identity operation refused",
  );
  await lift();
  await expect(
    courseBuilderAdapter.getUserByEmail?.(EMAIL),
  ).resolves.toMatchObject({ email: EMAIL });
  await expect(
    courseBuilderAdapter.findOrCreateUser(EMAIL),
  ).resolves.toMatchObject({ user: { email: EMAIL }, isNewUser: false });
  expect(
    driver.queries.some(
      (query) =>
        query.includes("egghead_ErasureSuppression") &&
        query.includes("is null"),
    ),
  ).toBe(true);
});
it.each(["false", "true"])(
  "missing key refuses both account operations even when registration block=%s",
  async (flag) => {
    const { courseBuilderAdapter } = await import("@/db");
    vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", flag);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    await expect(courseBuilderAdapter.getUserByEmail?.(EMAIL)).rejects.toThrow(
      "identity configuration missing",
    );
    await expect(courseBuilderAdapter.findOrCreateUser(EMAIL)).rejects.toThrow(
      "identity configuration missing",
    );
    expect(driver.queries).toHaveLength(0);
  },
);
it("missing key refuses real builder SDK token creation before SQL", async () => {
  const { courseBuilderAdapter } = await import("@/db");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(
    courseBuilderAdapter.createVerificationToken({
      identifier: EMAIL,
      token: "synthetic-blocked",
      expires: new Date("2030-01-01"),
    }),
  ).rejects.toThrow("verification refused");
  expect(driver.queries).toHaveLength(0);
});
it("actual builder SMTP checker alone uses the lift-filtered SQL; generic checker retains the row", async () => {
  const { isSignInSuppressed, isSuppressedRecipient } =
    await import("@/coursebuilder/erasure-suppression");
  await expect(isSignInSuppressed(EMAIL)).resolves.toBe(true);
  await lift();
  await expect(isSignInSuppressed(EMAIL)).resolves.toBe(false);
  await expect(isSuppressedRecipient(EMAIL)).resolves.toBe(true);
  expect(
    driver.queries.filter((query) => query.includes("is null")),
  ).toHaveLength(2);
  expect(driver.queries.at(-1)).not.toContain("is null");
});
it.skipIf(!rawUrl)(
  "native builder account creation is allowed for a lifted person buying again",
  async () => {
    if (!connection) throw new Error("Native fixture required");
    const email = "builder-new-returned@example.test";
    const hmac = await suppressionHmac(email, KEY);
    await connection.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, ?, ?)",
      [hmac, "builder_fixture", new Date("2026-11-01")],
    );
    const { courseBuilderAdapter } = await import("@/db");
    await expect(
      courseBuilderAdapter.findOrCreateUser(email),
    ).resolves.toMatchObject({ user: { email }, isNewUser: true });
    await expect(
      courseBuilderAdapter.findOrCreateUser(email),
    ).resolves.toMatchObject({ user: { email }, isNewUser: false });
  },
);
