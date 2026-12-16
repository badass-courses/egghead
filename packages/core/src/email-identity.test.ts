import { describe, expect, it } from "vitest";
import { exactVerificationToken, isSafeSignInEmail } from "./email-identity";

/** Look-alikes of `jose@example.com` that `utf8mb4_0900_ai_ci` treats as equal. */
const LOOK_ALIKES = [
  "jos\u00e9@example.com", // accented local part
  "jose@ex\u00e4mple.com", // accented (IDN) domain
  "stra\u00dfe@example.com", // \u00df equals ss
  "\uff4a\uff4f\uff53\uff45@example.com", // full-width letters
  "jose@xn--exmple-cua.com", // the IDN domain in punycode
];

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

describe("exactVerificationToken", () => {
  // Stands in for the database's accent-insensitive match: it finds the
  // stored row for any identifier the collation folds to the same key.
  const stored = { identifier: "jose@example.com", token: "hashed", expires: new Date(0) };
  const aiCi = async ({ identifier, token }: { identifier: string; token: string }) =>
    fold(identifier) === fold(stored.identifier) && token === stored.token ? stored : null;

  it("returns the token for the exact identifier", async () => {
    await expect(
      exactVerificationToken(aiCi)({ identifier: "jose@example.com", token: "hashed" }),
    ).resolves.toBe(stored);
  });

  it("the collation alone matches a look-alike: the negative control", async () => {
    await expect(aiCi({ identifier: "jos\u00e9@example.com", token: "hashed" })).resolves.toBe(
      stored,
    );
  });

  it.each(LOOK_ALIKES)("refuses %s without reading the token", async (identifier) => {
    let reads = 0;
    const use = exactVerificationToken(async (params: { identifier: string; token: string }) => {
      reads += 1;
      return aiCi(params);
    });
    await expect(use({ identifier, token: "hashed" })).resolves.toBeNull();
    expect(reads).toBe(0);
  });

  it("refuses a stored token whose identifier is not byte-for-byte the link's", async () => {
    // A token issued for a look-alike before this change, redeemed with the
    // plain address: the database matches it, the wrapper does not.
    const preDeploy = {
      identifier: "jos\u00e9@example.com",
      token: "hashed",
      expires: new Date(0),
    };
    const use = exactVerificationToken(async () => preDeploy);
    await expect(use({ identifier: "jose@example.com", token: "hashed" })).resolves.toBeNull();
  });
});
