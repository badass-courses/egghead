import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  authCapabilityViolations,
  createCapabilityProgram,
  type CapabilityBoundary,
} from "./auth-capability-fence";

const root = new URL("../", import.meta.url);
const repoPath = z.string().regex(/^(?!\/)(?!.*\.\.)[a-zA-Z0-9_./-]+\.[cm]?[jt]sx?$/);
const boundarySchema = z.strictObject({
  module: repoPath,
  exports: z.array(z.string().min(1)).min(1),
  callers: z.record(repoPath, z.string().trim().min(1)),
  usage: z.literal("direct-call"),
});
const boundaries = z
  .array(boundarySchema)
  .min(1)
  .parse(
    JSON.parse(readFileSync(new URL("scripts/contracts/renewal-capabilities.json", root), "utf8")),
  );
const boundary = boundaries[0];
assert.ok(boundary);
function files(directory: string): string[] {
  return readdirSync(new URL(directory, root), { withFileTypes: true }).flatMap((entry) => {
    if (["node_modules", "dist", ".next", ".turbo", "coverage"].includes(entry.name)) return [];
    const path = join(directory, entry.name);
    return entry.isDirectory()
      ? files(path)
      : /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec)\./.test(path)
        ? [path]
        : [];
  });
}
void test("the fixed renewal transport is reachable only by reasoned renewal job callers", () => {
  for (const entry of boundaries) {
    assert.ok(Object.keys(entry.callers).length > 0);
    readFileSync(new URL(entry.module, root), "utf8");
    for (const caller of Object.keys(entry.callers)) readFileSync(new URL(caller, root), "utf8");
  }
  // Runtime application and package sources, including JS and cross-app imports.
  // Explicit renewal operator callers are scanned too; unrelated operator scripts
  // and test fixtures are not production module entrypoints.
  const productionFiles = new Set([
    ...["apps/web/src", "apps/builder-egghead/src", "packages"].flatMap(files),
    ...boundaries.flatMap((entry) => Object.keys(entry.callers)),
  ]);
  const program = createCapabilityProgram([
    ...productionFiles,
    ...boundaries.map((entry) => entry.module),
  ]);
  for (const file of productionFiles) {
    const code = readFileSync(new URL(file, root), "utf8");
    for (const entry of boundaries)
      assert.deepEqual(
        authCapabilityViolations(code, file, entry, program),
        [],
        `${file} -> ${entry.module}`,
      );
  }
});
const virtualPath = (path: string) => join("apps/__renewal_policy_virtual__", path);
function fixtureViolations(code: string, file: string, entry: CapabilityBoundary) {
  const virtualFile = virtualPath(file);
  const virtualBoundary = {
    ...entry,
    module: virtualPath(entry.module),
    callers: Object.fromEntries(
      Object.entries(entry.callers).map(([path, reason]) => [virtualPath(path), reason]),
    ),
  };
  for (const path of [virtualFile, virtualBoundary.module, ...Object.keys(virtualBoundary.callers)])
    assert.equal(existsSync(path), false, `Fixture path must not exist: ${path}`);
  const sources = new Map([
    [
      virtualBoundary.module,
      entry.exports
        .map(
          (name) => `export async function ${name}(input: unknown) { return { status: 'sent' }; }`,
        )
        .join("\n") + "\nexport function renewalEmail(input: unknown) { return input; }",
    ],
    [virtualFile, code],
  ]);
  const program = createCapabilityProgram([virtualFile, virtualBoundary.module], sources);
  return authCapabilityViolations(code, virtualFile, virtualBoundary, program);
}
void test("an approved direct renewal call returns an ordinary receipt, not a capability", () => {
  const caller = "apps/web/src/subscriptions/renewal/runtime.ts";
  for (const code of [
    "import { sendRenewalNotice } from './delivery'; const receipt = await sendRenewalNotice(input); export const result = receipt;",
    "import { sendRenewalNotice } from './delivery'; export async function job(input) { return sendRenewalNotice(input); }",
    "import { sendRenewalNotice } from './delivery'; export const job = async (input) => sendRenewalNotice(input);",
  ])
    assert.deepEqual(fixtureViolations(code, caller, boundary), [], code);
});
void test("non-capability renewal rendering and the sole defining declaration remain allowed", () => {
  assert.deepEqual(
    fixtureViolations(
      "import { renewalEmail } from '../subscriptions/renewal/delivery'; renewalEmail(recipient);",
      "apps/web/src/coursebuilder/other-mail.ts",
      boundary,
    ),
    [],
  );
  assert.deepEqual(
    fixtureViolations(
      "export async function sendRenewalNotice(input) { return { status: 'sent' }; }",
      boundary.module,
      boundary,
    ),
    [],
  );
});
const negatives = z
  .array(z.strictObject({ name: z.string(), file: repoPath, code: z.string() }))
  .min(1)
  .parse(
    JSON.parse(
      readFileSync(new URL("scripts/fixtures/renewal-capabilities/negative.json", root), "utf8"),
    ),
  );
const transportBoundary = boundaries.find((entry) => entry.exports.includes("renewalDependencies"));
assert.ok(transportBoundary);
for (const fixture of [
  {
    name: "the read-only command acquiring the send-capable factory",
    file: "scripts/subscription-renewal-dry-run.ts",
    code: "import { renewalDependencies } from '../apps/web/src/subscriptions/renewal/runtime'; await renewalDependencies();",
  },
  {
    name: "generic mail acquiring the transport factory",
    file: "apps/web/src/coursebuilder/other-mail.ts",
    code: "import { renewalDependencies } from '../subscriptions/renewal/runtime'; const runtime = await renewalDependencies(); runtime.deps.send(recipient, candidate);",
  },
  {
    name: "the approved renewal job re-exporting the transport factory",
    file: "apps/web/src/inngest/subscription-renewal.ts",
    code: "import { renewalDependencies } from '../subscriptions/renewal/runtime'; export const leak = renewalDependencies;",
  },
])
  void test(`renewal transport refuses ${fixture.name}`, () => {
    const failures = fixtureViolations(fixture.code, fixture.file, transportBoundary);
    const expected = fixture.name.includes("re-exporting")
      ? /^unrecognised capability reference/
      : /^non-Auth caller$/;
    assert.ok(
      failures.some((failure) => expected.test(failure)),
      `${fixture.name}: ${failures.join(", ")}`,
    );
    assert.ok(!failures.some((failure) => /overlay|unresolved/.test(failure)), fixture.name);
  });
for (const fixture of negatives)
  void test(`renewal capability refuses ${fixture.name}`, () => {
    const failures = fixtureViolations(fixture.code, fixture.file, boundary);
    const expected = fixture.name.includes("unproved variable")
      ? /module acquisition|loader/
      : fixture.name === "another mail path imports the exception"
        ? /^non-Auth caller$/
        : fixture.name.includes("renames the import")
          ? /^capability import alias$/
          : fixture.name.includes("namespace")
            ? /^capability requires explicit named imports$/
            : fixture.name.includes("acquisition")
              ? /dynamic capability acquisition|loader/
              : ["re-export", "star re-export"].includes(fixture.name)
                ? /^capability re-export$/
                : fixture.name.includes("calls its own exception")
                  ? /^direct invocation requires a reviewed caller/
                  : /^unrecognised capability reference/;
    assert.ok(
      failures.some((failure) => expected.test(failure)),
      `${fixture.name}: ${failures.join(", ")}`,
    );
    assert.ok(!failures.some((failure) => /overlay|unresolved/.test(failure)), fixture.name);
  });
