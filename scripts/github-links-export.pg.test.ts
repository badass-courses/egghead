// The Rails GitHub links export, through the real psql as an operator runs it,
// against a synthetic copy of the three tables it reads, parsed by the tool's
// own parser. Its session is read only.
//
// Needs a throwaway local Postgres database ending in `_test` and `psql`:
//
//   GITHUB_LINKS_TEST_PG_URL='postgresql://postgres@localhost/rails_export_test' \
//     pnpm github:links:pg-test
//
// It drops and recreates its own schema, `github_links_export`, there.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { emailSha256, parseRailsExport } from "./github-links-model";

const SCHEMA = "github_links_export";
const EXPORT = fileURLToPath(new URL("sql/rails-github-links-export.sql", import.meta.url));
const raw = process.env["GITHUB_LINKS_TEST_PG_URL"];

/** Only a local database ending in `_test`: this test drops a schema. */
function localTestUrl(rawUrl: string) {
  const url = new URL(rawUrl);
  const host = url.searchParams.get("host");
  const local =
    ["127.0.0.1", "localhost", "::1", ""].includes(url.hostname) &&
    (host === null || host.startsWith("/"));
  if (!local || !url.pathname.endsWith("_test"))
    throw new Error("GITHUB_LINKS_TEST_PG_URL must be a local database ending in _test");
  return url.href;
}
const psql = (url: string, args: string[], input = "") =>
  execFileSync("psql", ["-X", url, "-v", "ON_ERROR_STOP=1", ...args], {
    encoding: "utf8",
    input,
    env: { ...process.env, PGOPTIONS: `-c search_path=${SCHEMA}` },
  });

const SETUP = `
DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
CREATE SCHEMA ${SCHEMA};
CREATE TABLE users (
  id serial PRIMARY KEY, provider text, uid text, email text,
  current_sign_in_at timestamp, last_sign_in_at timestamp, is_banned boolean
);
CREATE TABLE roles (id serial PRIMARY KEY, name text);
CREATE TABLE users_roles (user_id integer, role_id integer);
INSERT INTO roles (id, name) VALUES (1, 'pro'), (2, 'user'), (3, 'pro');
INSERT INTO users VALUES
  (10, 'github', '100', ' Member-10@Example.invalid', now(), NULL, NULL),
  (2, 'github', '102', 'member-2@example.invalid', now() - interval '2 years', now() - interval '3 years', false),
  (3, 'github', '103', 'member-3@example.invalid', NULL, now() - interval '30 days', true),
  (4, 'github', '104', 'member-4@example.invalid', NULL, NULL, false),
  (5, NULL, NULL, 'member-5@example.invalid', now(), now(), false),
  (6, 'github', NULL, 'member-6@example.invalid', now(), now(), false),
  (7, 'github', '', 'member-7@example.invalid', now(), now(), false),
  (8, 'other', '108', 'member-8@example.invalid', now(), now(), false),
  -- Every space Ruby strips, around an address that begins and ends with a v.
  (11, 'github', '111', E' \\t\\n\\x0B\\f\\rvera@example.dev \\t\\n\\x0B\\f\\r', NULL, NULL, false),
  (12, 'github', '112', NULL, NULL, NULL, false);
INSERT INTO users_roles VALUES (10, 1), (10, 3), (10, 2), (2, 2), (5, 1);
`;

const row = (
  id: string,
  github: string,
  facts: [boolean, boolean, boolean],
  email: string | null = `member-${id}@example.invalid`,
) => ({
  id,
  github,
  emailSha256: email === null ? null : emailSha256(email),
  pro: facts[0],
  recent: facts[1],
  banned: facts[2],
});

await test(
  "the export (real psql): each account once, no address, and a last line that counts them",
  { skip: raw === undefined ? "GITHUB_LINKS_TEST_PG_URL is not set" : false },
  () => {
    const url = localTestUrl(raw ?? "");
    psql(url, ["-q"], SETUP);
    const before = Date.now();
    const text = psql(url, ["-f", EXPORT]);
    assert.doesNotMatch(text, /@/);
    const { rows, takenAt } = parseRailsExport(text);
    // UTC, whatever zone the server and this session use.
    assert.ok(Math.abs(Date.parse(takenAt) - before) < 60_000, takenAt);
    assert.deepEqual(rows, [
      row("2", "102", [false, false, false]),
      row("3", "103", [false, true, true]),
      row("4", "104", [false, false, false]),
      row("10", "100", [true, true, false]),
      row("11", "111", [false, false, false], "vera@example.dev"),
      row("12", "112", [false, false, false], null),
    ]);
  },
);
