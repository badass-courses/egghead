import assert from "node:assert/strict";
import { test } from "node:test";
import {
  lessonExplicitlyProFromFields,
  lessonFreeForeverFromFields,
} from "../apps/web/src/content/lesson-access";
import { fixture } from "./rails-lessons-fixture";
import { runImport, undoPolicy } from "./rails-lessons-import";
import { lessonRows, readLessons } from "./rails-lessons-input";

void test("both page predicates agree for explicit free and paid input", () => {
  for (const access of ["pro", "free"] as const) {
    const row = readLessons(
      JSON.stringify({ ...fixture(1, access), freeForever: access === "free" }),
    )[0]?.lesson;
    assert.ok(row);
    const { lesson } = lessonRows(row, "test", "hash", new Date());
    assert.equal(lesson.fields.visibility, access === "pro" ? "pro" : "public");
    assert.equal(lessonExplicitlyProFromFields(lesson.fields), access === "pro");
    assert.equal(lessonFreeForeverFromFields(lesson.fields), access === "free");
  }
});

void test("a missing, mistyped, unknown or contradictory access signal rejects the file", () => {
  for (const change of [
    { access: undefined },
    { isPro: undefined },
    { access: "free" },
    { isPro: false },
    { isPro: "false" },
    { freeForever: true },
    { access: "free", isPro: false, freeForever: false },
    { access: "free", isPro: false, isProContent: true },
    { access: "unknown" },
  ]) {
    assert.throws(() => readLessons(JSON.stringify({ ...fixture(1), ...change })), /line 1/);
  }
});

void test("a repeated JSON key cannot turn paid input into free input", () => {
  const free = JSON.stringify(fixture(1, "free"));
  assert.throws(() => readLessons(`{"isPro":true,${free.slice(1)}`), /Duplicate key/);
});

void test("invalid records, repeated identities and public video references are rejected", () => {
  const first = fixture(1);
  for (const change of [
    { railsId: 1 },
    { slug: first.slug },
    { video: first.video },
    { state: "draft" },
    { slug: "bad/path" },
    { duration: -1 },
    { body: fixture(2).video.muxPlaybackId },
    { transcript: "https://stream.mux.com/example" },
    { instructor: null },
  ]) {
    assert.throws(
      () =>
        readLessons(JSON.stringify(first) + "\n" + JSON.stringify({ ...fixture(2), ...change })),
      /line 2/,
    );
  }
  assert.throws(() => readLessons("{"), /line 1/);
});

/** The lesson's fields as they'd be written, with one thing changed in the export. */
const fieldsOf = (change: object) => {
  const row = readLessons(JSON.stringify({ ...fixture(1), ...change }))[0]?.lesson;
  assert.ok(row);
  return lessonRows(row, "test", "hash", new Date(0)).lesson.fields;
};

void test("the addresses of a lesson's code come along, and only web addresses pass", () => {
  const before = fieldsOf({});
  assert.ok(!("codeUrl" in before) && !("github" in before));
  assert.deepEqual(fieldsOf({ codeUrl: null, repoUrl: null }), before);
  const codeUrl = "https://codesandbox.io/s/example";
  const repoUrl = "https://github.com/eggheadio/example/tree/main";
  assert.deepEqual(fieldsOf({ codeUrl }), { ...before, codeUrl });
  assert.deepEqual(fieldsOf({ repoUrl }), { ...before, github: repoUrl });
  assert.deepEqual(fieldsOf({ codeUrl, repoUrl }), { ...before, codeUrl, github: repoUrl });
  for (const key of ["codeUrl", "repoUrl"]) {
    for (const address of [
      "",
      "github.com/a",
      "javascript:alert(1)",
      "https://a:b@github.com/",
      1,
    ]) {
      assert.throws(() => fieldsOf({ [key]: address }), new RegExp(`line 1: ${key}`));
    }
    assert.throws(
      () => fieldsOf({ [key]: `https://a.test/${fixture(1).video.muxPlaybackId}` }),
      /public text on line 1/,
    );
  }
});

void test("playback is required even when an asset exists", () => {
  for (const video of [
    undefined,
    null,
    {},
    { muxAssetId: "a".repeat(40) },
    { muxPlaybackId: null },
  ]) {
    assert.equal(readLessons(JSON.stringify({ ...fixture(1), video }))[0]?.lesson, null);
  }
});

void test("malformed playback stops the file instead of becoming a skip", () => {
  for (const muxPlaybackId of ["", "bad", "x".repeat(129), "x".repeat(35) + "/", false]) {
    const row = { ...fixture(2), video: { muxPlaybackId } };
    assert.throws(
      () => readLessons(JSON.stringify(fixture(1)) + "\n" + JSON.stringify(row)),
      /line 2: video.muxPlaybackId/,
    );
  }
});

void test("no text field can expose another line's playback in either order", () => {
  const paid = fixture(1);
  const playback = paid.video.muxPlaybackId.toLowerCase();
  const source = JSON.stringify({ ...paid, video: { muxPlaybackId: playback } });
  for (const key of ["title", "slug", "summary", "body", "transcript"]) {
    const free = { ...fixture(2, "free"), [key]: `prefix${playback}suffix` };
    const text = JSON.stringify(free);
    assert.throws(() => readLessons(source + "\n" + text), /public text on line 2/);
    assert.throws(() => readLessons(text + "\n" + source), /public text on line 1/);
    assert.throws(
      () => readLessons(JSON.stringify({ ...free, video: null }) + "\n" + source),
      /public text on line 1/,
    );
  }
});

void test("no write mode can omit confirmation or combine flags", async () => {
  const args = ["--source", "unused", "--created-by", "test"];
  await Promise.all(
    ["--apply", "--undo"].map(async (mode) => {
      await assert.rejects(runImport([...args, mode, "--expect-plan", "hash"]), /confirm-database/);
      await assert.rejects(runImport([...args, mode, "--confirm-database", "db"]), /expect-plan/);
      await assert.rejects(runImport([...args, mode, "--dry-run"]), /Choose one/);
    }),
  );
});

void test("only undo can explicitly accept a changed login, and absence then fails", async () => {
  assert.throws(() => undoPolicy(true, false), /Login changed.*--allow-different-login/);
  assert.equal(undoPolicy(false, false).failed("absent"), false);
  assert.equal(undoPolicy(false, true).failed("absent"), false);
  const changed = undoPolicy(true, true);
  assert.equal(changed.loginChanged, true);
  assert.equal(changed.failed("absent"), true);
  assert.equal(changed.failed("refused_changed"), true);
  assert.equal(changed.failed("removed"), false);
  await assert.rejects(runImport(["--dry-run", "--allow-different-login"]), /requires --undo/);
  await assert.rejects(runImport(["--apply", "--allow-different-login"]), /requires --undo/);
});
