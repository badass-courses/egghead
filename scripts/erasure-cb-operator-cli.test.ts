import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, symlink, stat, cp } from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { transportSha } from "./erasure-cb-transport";
import { parseCompletedAuthority } from "./erasure-cb-authority-contract";
import { fixtureCustodyRecord, fixtureCustodyBytes } from "./fixtures/erasure-cb/custody-authority";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const key = "synthetic-operator-cli-key";
const sourceNames = [
  "rails-erasure-cb-task.rb",
  "rails-erasure-cb-support.rb",
  "rails-erasure-cb-evidence.rb",
] as const;

void test("documented pnpm authority, reviewed-source bundle, overrides and decrypt commands use real argument parsing", async () => {
  const dir = await mkdtemp(
    path.join(process.env["TMPDIR"] ?? path.join(homedir(), ".cache"), "erasure-operator-cli-"),
  );
  const repo = path.join(dir, "operator");
  await mkdir(repo, { mode: 0o700 });
  await cp(path.join(root, "scripts"), path.join(repo, "scripts"), { recursive: true });
  const pkg = z
    .object({ scripts: z.record(z.string(), z.string()), packageManager: z.string() })
    .parse(JSON.parse(await readFile(path.join(root, "package.json"), "utf8")));
  const commands = [
    "erasure:cb:authority",
    "erasure:cb:prepare-rails-task",
    "erasure:cb:decrypt-rails",
  ];
  // Preserve the actual package scripts verbatim. Only process-local fixture
  // paths are linked; Git below is real and talks exclusively to a local bare origin.
  await writeFile(
    path.join(repo, "package.json"),
    JSON.stringify({
      type: "module",
      packageManager: pkg.packageManager,
      scripts: Object.fromEntries(commands.map((name) => [name, pkg.scripts[name]])),
    }),
  );
  await symlink(path.join(root, "node_modules"), path.join(repo, "node_modules"));
  await symlink(path.join(root, "apps"), path.join(repo, "apps"));
  await symlink(path.join(root, "tsconfig.base.json"), path.join(repo, "tsconfig.base.json"));
  await symlink(path.join(root, "packages"), path.join(repo, "packages"));
  const env = {
    // A pre-push hook exports GIT_DIR for the real checkout. The fixture
    // must discover its own repository before it initializes a bare origin.
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    NODE_ENV: process.env.NODE_ENV,
    ERASURE_SUPPRESSION_HMAC_KEY: key,
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    pnpm_config_verify_deps_before_run: "false",
  };
  const git = async (...args: string[]) =>
    (await run("git", args, { cwd: repo, env })).stdout.trim();
  await git("init", "--initial-branch=main");
  await git("config", "user.name", "shitratgit[bot]");
  await git("config", "user.email", "286405550+shitratgit[bot]@users.noreply.github.com");
  await run("git", ["init", "--bare", "--initial-branch=main", path.join(dir, "origin.git")], {
    env,
  });
  await git("remote", "add", "origin", path.join(dir, "origin.git"));
  await Promise.all(
    sourceNames.map((name) =>
      writeFile(path.join(repo, "scripts", name), `# reviewed fixture ${name}\n`),
    ),
  );
  await git("add", "--", ...sourceNames.map((name) => `scripts/${name}`));
  await git("commit", "-m", "reviewed fixture");
  const revision = await git("rev-parse", "HEAD");
  await git("push", "origin", "main");
  // Deliberately make local refs stale and working-tree Ruby different. The
  // CLI must fetch main and select git-show bytes, never current disk contents.
  await git("update-ref", "-d", "refs/remotes/origin/main");
  await Promise.all(
    sourceNames.map((name) =>
      writeFile(path.join(repo, "scripts", name), `# UNREVIEWED ${name}\n`),
    ),
  );
  const pnpm = async (command: string, args: string[], extraEnv: Record<string, string> = {}) =>
    run("pnpm", [command, ...args], {
      cwd: repo,
      env: { ...env, ...extraEnv },
      maxBuffer: 1024 * 1024,
    });
  const candidates = path.join(dir, "candidates.json");
  const candidateBytes =
    JSON.stringify({ version: 2, hmacs: [await suppressionHmac("fixture@example.invalid", key)] }) +
    "\n";
  await writeFile(candidates, candidateBytes, { mode: 0o600 });
  const rows = path.join(dir, "axiom-fixture.json");
  await writeFile(
    rows,
    JSON.stringify([
      {
        _time: "2026-02-06T00:00:00Z",
        event_time: "2026-02-06T00:00:00Z",
        email: "fixture@example.invalid",
        event: "user.deletion_started",
        user_id: 42,
      },
      {
        _time: "2026-02-06T01:00:00Z",
        event_time: "2026-02-06T01:00:00Z",
        email: null,
        event: "user.deletion_completed",
        user_id: 42,
      },
    ]),
  );
  const authority = path.join(dir, "authority.json"),
    receipt = path.join(dir, "authority.receipt.json");
  const authorityArgs = [
    "--candidate-file",
    candidates,
    "--candidate-sha",
    transportSha(candidateBytes),
    "--end",
    "2026-03-01T00:00:00.000Z",
  ];
  const httpEnv = {
    AXIOM_QUERY_TOKEN: "synthetic-query-token",
    ERASURE_AUTHORITY_FIXTURE: rows,
    NODE_OPTIONS: `--import=${fileURLToPath(new URL("fixtures/erasure-cb/authority-http.mjs", import.meta.url))}`,
  };
  const collected = await pnpm(
    "erasure:cb:authority",
    [...authorityArgs, "--out", authority, "--receipt-out", receipt],
    httpEnv,
  );
  assert.match(collected.stdout, /erasure_authority_written/);
  const authorityBytes = await readFile(authority, "utf8");
  assert.equal(JSON.parse(authorityBytes).records[0].erasedAt, "2026-02-06T00:00:00.000Z");
  await pnpm(
    "erasure:cb:authority",
    [
      ...authorityArgs,
      "--verify-receipt",
      receipt,
      "--out",
      path.join(dir, "requery.json"),
      "--receipt-out",
      path.join(dir, "requery.receipt.json"),
    ],
    httpEnv,
  );
  assert.equal(await readFile(path.join(dir, "requery.json"), "utf8"), authorityBytes);
  const custodyFile = path.join(dir, "custody.json");
  const custodyBytes = fixtureCustodyBytes([
    fixtureCustodyRecord(await suppressionHmac("fixture@example.invalid", key)),
  ]);
  await writeFile(custodyFile, custodyBytes);
  const emptyRows = path.join(dir, "empty-axiom.json");
  await writeFile(emptyRows, "[]");
  const mixedEnv = { ...httpEnv, ERASURE_AUTHORITY_FIXTURE: emptyRows };
  const mixedArgs = [
    ...authorityArgs,
    "--custody-file",
    custodyFile,
    "--custody-sha",
    transportSha(custodyBytes),
  ];
  const mixedOutput = path.join(dir, "mixed.json"),
    mixedReceipt = path.join(dir, "mixed.receipt.json");
  const mixed = await pnpm(
    "erasure:cb:authority",
    [...mixedArgs, "--out", mixedOutput, "--receipt-out", mixedReceipt],
    mixedEnv,
  );
  assert.match(mixed.stdout, /custodyEraseReceipt/);
  const mixedBytes = await readFile(mixedOutput, "utf8");
  const mixedAuthority = parseCompletedAuthority(mixedBytes);
  assert.ok(mixedAuthority.version === 3);
  assert.equal(mixedAuthority.records[0]?.source, "custody-erase-receipt");
  assert.equal(mixedAuthority.receipt.authoritySources.custodyEraseReceipt, 1);
  await pnpm(
    "erasure:cb:authority",
    [
      ...mixedArgs,
      "--verify-receipt",
      mixedReceipt,
      "--out",
      path.join(dir, "mixed-requery.json"),
      "--receipt-out",
      path.join(dir, "mixed-requery.receipt.json"),
    ],
    mixedEnv,
  );
  assert.equal(await readFile(path.join(dir, "mixed-requery.json"), "utf8"), mixedBytes);
  await assert.rejects(
    pnpm(
      "erasure:cb:authority",
      [
        ...authorityArgs,
        "--custody-file",
        custodyFile,
        "--out",
        path.join(dir, "unpinned.json"),
        "--receipt-out",
        path.join(dir, "unpinned.receipt.json"),
      ],
      mixedEnv,
    ),
    /CUSTODY_RECEIPT_PIN_REQUIRED/,
  );
  await assert.rejects(
    pnpm(
      "erasure:cb:authority",
      [
        ...authorityArgs,
        "--candidate-sha",
        "0".repeat(64),
        "--out",
        path.join(dir, "bad-authority"),
        "--receipt-out",
        path.join(dir, "bad-receipt"),
      ],
      httpEnv,
    ),
    /AUTHORITY_CANDIDATE_PIN_MISMATCH/,
  );
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 3072,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const publicKey = path.join(dir, "public.pem"),
    privateKey = path.join(dir, "private.pem"),
    bundle = path.join(dir, "bundle.gz");
  await writeFile(publicKey, pair.publicKey, { mode: 0o600 });
  await writeFile(privateKey, pair.privateKey, { mode: 0o600 });
  const recipientArgs = [
    "--public-key",
    publicKey,
    "--recipient-sha",
    transportSha(pair.publicKey),
  ];
  const bundleArgs = [
    "--mode",
    "bundle",
    "--revision",
    revision,
    ...recipientArgs,
    "--candidates",
    candidates,
    "--candidate-sha",
    transportSha(candidateBytes),
    "--authority",
    authority,
    "--authority-sha",
    transportSha(authorityBytes),
  ];
  const prepared = await pnpm("erasure:cb:prepare-rails-task", [...bundleArgs, "--out", bundle]);
  assert.match(prepared.stdout, /rails_bundle_prepared/);
  const legacyAuthority = path.join(root, "scripts/fixtures/erasure-cb/authority-v1.json");
  await assert.rejects(
    pnpm("erasure:cb:prepare-rails-task", [
      ...bundleArgs,
      "--authority",
      legacyAuthority,
      "--authority-sha",
      transportSha(await readFile(legacyAuthority)),
      "--out",
      path.join(dir, "legacy.gz"),
    ]),
    (error: unknown) => {
      const failure = z.object({ stderr: z.string() }).parse(error);
      const refusal = failure.stderr.match(/AUTHORITY_V1_START_ONLY_REFUSED/)?.[0];
      assert.equal(refusal, "AUTHORITY_V1_START_ONLY_REFUSED");
      console.log(`v1 pnpm bundle stderr (code only): ${refusal}`);
      return true;
    },
  );
  await assert.rejects(stat(path.join(dir, "legacy.gz")), { code: "ENOENT" });
  console.log("v1 pnpm bundle output: not written (stat ENOENT)");
  assert.equal(await git("rev-parse", "origin/main"), revision);
  const bytes = await readFile(bundle);
  const unpacked = z
    .object({
      revision: z.string(),
      files: z.array(z.object({ name: z.string(), body: z.string(), sha256: z.string() })),
    })
    .parse(JSON.parse(gunzipSync(bytes).toString()));
  assert.equal(unpacked.revision, revision);
  for (const file of unpacked.files) {
    assert.equal(file.body, `# reviewed fixture ${file.name}\n`);
    assert.equal(file.sha256, transportSha(file.body));
  }
  // An unmerged commit exists locally, so failure proves merge-base rejection,
  // not merely failure to resolve a nonexistent SHA.
  await git("add", "--", ...sourceNames.map((name) => `scripts/${name}`));
  await git("commit", "-m", "unmerged fixture");
  const unmerged = await git("rev-parse", "HEAD");
  await assert.rejects(
    pnpm("erasure:cb:prepare-rails-task", [
      ...bundleArgs,
      "--revision",
      unmerged,
      "--out",
      path.join(dir, "unmerged.gz"),
    ]),
    /TASK_SOURCE_NOT_ON_MAIN/,
  );
  await assert.rejects(stat(path.join(dir, "unmerged.gz")), { code: "ENOENT" });
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const url = path.join(dir, "bundle.url");
  await writeFile(
    url,
    `https://fixture.s3.us-east-1.amazonaws.com/bundle.gz?X-Amz-Date=${stamp}&X-Amz-Expires=900&X-Amz-Signature=${"a".repeat(64)}`,
  );
  const overrides = path.join(dir, "overrides.json");
  await pnpm("erasure:cb:prepare-rails-task", [
    "--mode",
    "overrides",
    ...recipientArgs,
    "--container",
    "rails-app",
    "--bundle",
    bundle,
    "--bundle-sha",
    transportSha(bytes),
    "--bundle-url-file",
    url,
    "--out",
    overrides,
  ]);
  assert.ok(Buffer.byteLength(await readFile(overrides)) <= 8193);
  // Real Ruby recipient sealing, then the documented pnpm decrypt path.
  const sealed = JSON.stringify({ iv: "1".repeat(24), tag: "2".repeat(32), ciphertext: "abcd" });
  const wrapped = await run(
    "ruby",
    [
      "-r",
      path.join(root, "scripts/rails-erasure-cb-support.rb"),
      "-e",
      "ErasureCbSupport.write_transport(STDOUT, ErasureCbSupport.transport(ENV.fetch('FIXTURE_SEALED'), ErasureCbSupport.recipient_key(ENV.fetch('ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM'))))",
    ],
    {
      env: {
        ...env,
        FIXTURE_SEALED: sealed,
        ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: pair.publicKey,
      },
    },
  );
  const capture = path.join(dir, "capture.json"),
    decrypted = path.join(dir, "rails.sealed");
  await writeFile(
    capture,
    JSON.stringify({ events: [{ message: "bundler noise" }, { message: wrapped.stdout.trim() }] }),
  );
  const restored = await pnpm("erasure:cb:decrypt-rails", [
    "--capture",
    capture,
    "--private-key",
    privateKey,
    "--out",
    decrypted,
  ]);
  assert.match(restored.stdout, /rails_evidence_decrypted/);
  assert.equal(await readFile(decrypted, "utf8"), sealed);
  assert.equal((await stat(decrypted)).mode & 0o777, 0o600);
  await assert.rejects(
    pnpm("erasure:cb:decrypt-rails", [
      "--capture",
      capture,
      "--private-key",
      privateKey,
      "--out",
      decrypted,
    ]),
    /EEXIST/,
  );
});
