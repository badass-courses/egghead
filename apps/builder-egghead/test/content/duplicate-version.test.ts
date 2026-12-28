import { DatabaseError } from "@planetscale/database";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/db", () => ({ courseBuilderAdapter: {}, db: {} }));

const { isDuplicateVersion } = await import("@/lib/posts-version-query");

/**
 * The MySQL test in post-version-race.mysql.test.ts needs a database, so CI
 * skips it. This one pins the message PlanetScale wraps around MySQL's.
 */
const versionId = `version~${"0123456789abcdef".repeat(4)}`;
const cut = versionId.slice(0, 64);
const planetscale = (entry: string, key: string) =>
  `target: egghead.-.primary: vttablet: rpc error: code = AlreadyExists desc = ` +
  `Duplicate entry '${entry}' for key '${key}' (errno 1062) (sqlstate 23000) ` +
  `(CallerID: caller): Sql: "insert into egghead_ContentResourceVersion(id) values (:v1)", ` +
  `BindVars: {REDACTED}`;
const failure = (message: string) =>
  new DatabaseError(message, 400, { code: "ALREADY_EXISTS", message });

describe("isDuplicateVersion", () => {
  it.each(["egghead_ContentResourceVersion.PRIMARY", "PRIMARY"])(
    "knows this version's own duplicate, by key %s",
    (key) => {
      expect(isDuplicateVersion(failure(planetscale(cut, key)), versionId)).toBe(true);
    },
  );

  it.each([
    ["another version", planetscale("version~other", "egghead_ContentResourceVersion.PRIMARY")],
    [
      "the version number",
      planetscale("post_1-2", "egghead_ContentResourceVersion.uq_resource_version_number"),
    ],
    ["another table", planetscale(cut, "egghead_ContentResource.PRIMARY")],
    ["another error", "target: egghead.-.primary: vttablet: rpc error: code = Unavailable"],
  ])("leaves every other error alone: %s", (_, message) => {
    expect(isDuplicateVersion(failure(message), versionId)).toBe(false);
  });

  it("leaves a value that isn't an error alone", () => {
    const message = planetscale(cut, "egghead_ContentResourceVersion.PRIMARY");
    expect(isDuplicateVersion({ message }, versionId)).toBe(false);
  });
});
