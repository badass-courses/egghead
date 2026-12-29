import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";

import { AUTH_QUERY_FINGERPRINTS as Q } from "../../src/db/auth-query-fingerprints";

type Row = { identifier: string; token: string; expires: string };
/** The token table behind one connection, which takes statements in the order they are sent. */
const db = vi.hoisted(() => ({
  rows: new Array<Row>(),
  /** What a rollback puts back. Null when no transaction is open: then a statement stays. */
  before: null as Row[] | null,
  /** The tokens of the deletes that were sent. */
  deletes: new Array<unknown>(),
  /** The delete that ends the transaction, as a deadlock does. */
  deadlockAt: null as string | null,
}));
vi.mock("../../src/db/auth-database", () => {
  const execute = async (
    input: string | { sql: string },
    [identifier, token]: readonly unknown[],
  ) => {
    const sql = typeof input === "string" ? input : input.sql;
    if (sql === Q.deleteToken) db.deletes.push(token);
    await Promise.resolve();
    const isIt = (row: Row) =>
      row.identifier === identifier && (sql === Q.tokenByIdentifier || row.token === token);
    if (sql === Q.tokenByIdentifier || sql === Q.tokenByPair) return [db.rows.filter(isIt), []];
    if (sql !== Q.deleteToken) throw new Error("Unexpected statement");
    if (token === db.deadlockAt) {
      db.rows = db.before ?? db.rows;
      db.before = null;
      throw new Error("synthetic deadlock");
    }
    const kept = db.rows.filter((row) => !isIt(row));
    const affectedRows = db.rows.length - kept.length;
    db.rows = kept;
    return [{ affectedRows }, []];
  };
  const connection = {
    execute,
    beginTransaction: async () => {
      db.before = db.rows;
    },
    commit: async () => {
      db.before = null;
    },
    rollback: async () => {
      db.rows = db.before ?? db.rows;
      db.before = null;
    },
    destroy: () => {},
    release: () => {},
  };
  return { getAuthMysqlPool: () => ({ getConnection: async () => connection }) };
});
import { ConsumedSignupLink, consumeLoginOnlyToken } from "../../src/server/login-only-token";
import { signInLinkIdentifier } from "../../src/signup/signin-link";

const SECRET = "A".repeat(43);
const PAIR = { identifier: "member@example.test", token: "b".repeat(64) };
const binding = `login-only-user:${createHash("sha256")
  .update(JSON.stringify([PAIR.identifier, PAIR.token]))
  .digest("hex")}`;
const row = (identifier: string, token: string): Row => ({
  identifier,
  token,
  expires: "2099-01-01 00:00:00.000",
});

beforeEach(() => {
  db.rows = [];
  db.before = null;
  db.deletes = [];
  db.deadlockAt = null;
});

it.each([
  {
    name: "a sign-in link",
    first: [],
    identifier: signInLinkIdentifier(SECRET),
    use: async () => (await ConsumedSignupLink.consume(SECRET, new Date()))?.userId ?? null,
  },
  {
    name: "a sign-in token with its user",
    first: [row(PAIR.identifier, PAIR.token)],
    identifier: binding,
    use: async () => (await consumeLoginOnlyToken(PAIR))?.userId ?? null,
  },
])(
  "$name: when a delete ends the transaction, nothing more is sent and the next try is refused",
  async ({ first, identifier, use }) => {
    const pair = first.map(({ token }) => token);
    // Proof that this reads and deletes the right rows: with one it works, once.
    db.rows = [...first, row(identifier, "user-one")];
    expect(await use()).toBe("user-one");
    expect(db.rows).toEqual([]);
    expect(await use()).toBeNull();

    const rows = [...first, row(identifier, "user-one"), row(identifier, "user-two")];
    db.rows = rows;
    db.deletes = [];
    db.deadlockAt = "user-one";
    await expect(use()).rejects.toThrow("synthetic deadlock");
    expect(db.deletes).toEqual([...pair, "user-one"]);
    expect(db.rows).toEqual(rows);

    db.deadlockAt = null;
    expect(await use()).toBeNull();
    expect(db.rows).toEqual([]);
  },
);
