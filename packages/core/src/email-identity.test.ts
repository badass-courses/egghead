import { describe, expect, it } from "vitest";
import { exactVerificationToken, isSafeSignInEmail, signInEmailRefusal } from "./email-identity";

/** Look-alikes of `jose@example.com` that `utf8mb4_0900_ai_ci` treats as equal. */
const LOOK_ALIKES = [
  "jos\u00e9@example.com", // accented local part
  "jose@ex\u00e4mple.com", // accented (IDN) domain
  "stra\u00dfe@example.com", // \u00df equals ss
  "\uff4a\uff4f\uff53\uff45@example.com", // full-width letters
  "jose@xn--exmple-cua.com", // the IDN domain in punycode
];

describe("signInEmailRefusal", () => {
  it.each([
    ["jose@example.com", null],
    [42, "not_string"],
    ["", "malformed"],
    ["jos\u00e9@example.com", "not_printable_ascii"],
    ["\uff4a\uff4f\uff53\uff45@example.com", "not_printable_ascii"],
    ["jo se@example.com", "not_printable_ascii"],
    ["jose\t@example.com", "not_printable_ascii"],
    ["jose@evil.example@example.com", "malformed"],
    ["@example.com", "malformed"],
    ["jose@xn--exmple-cua.com", "punycode"],
  ])("%s is %s", (email, reason) => {
    expect(signInEmailRefusal(email)).toBe(reason);
  });
});

describe("isSafeSignInEmail", () => {
  it("accepts a plain ASCII email, with ASCII spaces around it", () => {
    expect(isSafeSignInEmail("jose@example.com")).toBe(true);
    expect(isSafeSignInEmail("  Jose.Smith+tag@Example.CO.uk ")).toBe(true);
  });

  it.each(LOOK_ALIKES)("refuses the look-alike %s", (email) => {
    expect(isSafeSignInEmail(email)).toBe(false);
  });

  it("refuses non-strings, controls, inner spaces and malformed addresses", () => {
    for (const email of [
      null,
      undefined,
      42,
      "",
      "@example.com",
      "jose@",
      "jo se@example.com",
      "jose@example.com\n",
      "\tjose@example.com",
      // Exactly one @.
      "jose@evil.example@example.com",
      "jose@@example.com",
      '"a@b"@example.com',
    ]) {
      expect(isSafeSignInEmail(email), String(email)).toBe(false);
    }
  });
});

/** Stands in for the collation: accents, compatibility forms and ß fold away. */
const fold = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/\u00df/g, "ss")
    .toLowerCase();

type Params = { identifier: string; token: string };
type Row = { identifier: string; token: string; expires: Date };

/**
 * A token table that matches accent-insensitively, as the database does:
 * `peek` reads, `use` deletes what it matched (the adapter's behaviour).
 */
function aiCiTable(rows: Row[]) {
  const calls = { peek: 0, use: 0 };
  const matches = ({ identifier, token }: Params) =>
    rows.filter((row) => fold(row.identifier) === fold(identifier) && row.token === token);
  const peek = async (params: Params) => {
    calls.peek += 1;
    return matches(params).map((row) => row.identifier);
  };
  const use = async (params: Params) => {
    calls.use += 1;
    const [found] = matches(params);
    if (!found) return null;
    rows.splice(rows.indexOf(found), 1);
    return found;
  };
  return { rows, calls, peek, use, wrapped: exactVerificationToken(peek, use) };
}

const row = (identifier: string): Row => ({ identifier, token: "hashed", expires: new Date(0) });

describe("exactVerificationToken", () => {
  it("returns and consumes the token for the exact identifier", async () => {
    const table = aiCiTable([row("jose@example.com")]);
    await expect(
      table.wrapped({ identifier: "jose@example.com", token: "hashed" }),
    ).resolves.toMatchObject({ identifier: "jose@example.com" });
    expect(table.rows).toEqual([]);
  });

  it("the collation alone matches and consumes a look-alike: the negative control", async () => {
    const table = aiCiTable([row("jos\u00e9@example.com")]);
    await expect(
      table.use({ identifier: "jose@example.com", token: "hashed" }),
    ).resolves.toMatchObject({
      identifier: "jos\u00e9@example.com",
    });
    expect(table.rows).toEqual([]);
  });

  it.each(LOOK_ALIKES)("refuses %s without reading or consuming anything", async (identifier) => {
    const table = aiCiTable([row("jose@example.com")]);
    await expect(table.wrapped({ identifier, token: "hashed" })).resolves.toBeNull();
    expect(table.calls).toEqual({ peek: 0, use: 0 });
    expect(table.rows).toHaveLength(1);
  });

  it("refuses a stored token whose identifier differs, and leaves the row stored", async () => {
    // A token issued for a look-alike, redeemed with the plain address: the
    // database matches it, so only the read-only peek may run.
    const table = aiCiTable([row("jos\u00e9@example.com")]);
    await expect(
      table.wrapped({ identifier: "jose@example.com", token: "hashed" }),
    ).resolves.toBeNull();
    expect(table.calls).toEqual({ peek: 1, use: 0 });
    expect(table.rows).toEqual([row("jos\u00e9@example.com")]);
  });
});
