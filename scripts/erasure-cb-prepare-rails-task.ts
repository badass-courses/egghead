import { parseArgs, promisify } from "node:util";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { z } from "zod";
import {
  sealTaskInput,
  suppressionKey,
  recipientFingerprint,
  transportSha,
} from "./erasure-cb-transport";
import { errorCode, refuse, ErasureError } from "./erasure-cb-evidence";

export class OverrideBudgetError extends ErasureError {
  constructor(readonly bytes: number) {
    super("ECS_OVERRIDE_BUDGET_EXCEEDED");
  }
}
const files = [
  "rails-erasure-cb-task.rb",
  "rails-erasure-cb-support.rb",
  "rails-erasure-cb-evidence.rb",
] as const;
export function buildTaskBundle(input: {
  revision: string;
  publicPem: string;
  key: string;
  candidateBytes: string;
  authorityBytes: string;
  sources: readonly [string, string, string];
  validationNowMs?: number;
}) {
  const revision = z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(input.revision);
  const data = {
    version: 1,
    revision,
    recipientSha256: recipientFingerprint(input.publicPem),
    encryptedInput: sealTaskInput(input),
    files: files.map((name, index) => {
      const body = input.sources[index];
      if (body === undefined) refuse("TASK_SOURCE_MISSING");
      return { name, body, sha256: transportSha(body) };
    }),
  };
  return gzipSync(Buffer.from(JSON.stringify(data)), { level: 9 });
}
function presignedS3Url(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !/^(?:[a-z0-9.-]+\.)?s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname)
  )
    refuse("BUNDLE_HTTPS_S3_URL_REQUIRED");
  const date = url.searchParams.get("X-Amz-Date") ?? "";
  const ttl = Number(url.searchParams.get("X-Amz-Expires"));
  if (!/^\d{8}T\d{6}Z$/.test(date) || !Number.isInteger(ttl) || ttl < 1 || ttl > 900)
    refuse("BUNDLE_URL_EXPIRY_INVALID");
  const started = Date.parse(
    `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`,
  );
  if (
    !Number.isFinite(started) ||
    started > Date.now() + 60000 ||
    started + ttl * 1000 <= Date.now()
  )
    refuse("BUNDLE_URL_EXPIRED_OR_FUTURE");
  return value;
}
export function measureTaskOverrides(input: {
  bundleSha: string;
  bundleUrl: string;
  publicPem: string;
  container: string;
}) {
  const digest = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(input.bundleSha);
  const container = z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,255}$/)
    .parse(input.container);
  recipientFingerprint(input.publicPem);
  const url = presignedS3Url(input.bundleUrl);
  // URL is deliberately an environment value, never interpolated into shell code.
  // The public digest is pinned in the command, before parsing/loading any bundle.
  const loader = `begin;u=URI(ENV.fetch("ERASURE_BUNDLE_URL"));raise "url" unless u.is_a?(URI::HTTPS)&&u.userinfo.nil?&&u.host.match?(/\\A(?:[a-z0-9.-]+\\.)?s3(?:[.-][a-z0-9-]+)?\\.amazonaws\\.com\\z/);r=Net::HTTP.start(u.host,u.port,use_ssl:true,verify_mode:OpenSSL::SSL::VERIFY_PEER,verify_hostname:true,min_version:OpenSSL::SSL::TLS1_2_VERSION,open_timeout:10,read_timeout:30){|h|h.get(u.request_uri)};raise "fetch_or_sha" unless r.code=="200"&&Digest::SHA256.hexdigest(r.body)=="${digest}";b=JSON.parse(Zlib::GzipReader.new(StringIO.new(r.body)).read);raise "bundle" unless b.fetch("version")==1&&b.fetch("files").map{|s|s.fetch("name")}.sort==${JSON.stringify([...files].toSorted())};Dir.mktmpdir("erasure-code-"){|d|b.fetch("files").each{|s|raise "source_sha" unless Digest::SHA256.hexdigest(s.fetch("body"))==s.fetch("sha256");File.open(File.join(d,s.fetch("name")),File::WRONLY|File::CREAT|File::EXCL,0600){|o|o.write(s.fetch("body"))}};ENV["ERASURE_TASK_INPUT_B64"]=b.fetch("encryptedInput");load File.join(d,"rails-erasure-cb-task.rb")};rescue StandardError,SystemExit;STDERR.write(%q({"event":"rails_bundle_failed","code":"RAILS_BUNDLE_FETCH_OR_SHA_INVALID"})+"\\n");exit 1;end`;
  const quoted = "'" + loader.replaceAll("'", "'\\''") + "'";
  const overrides = {
    containerOverrides: [
      {
        name: container,
        command: [
          `bundle exec ruby -rnet/http -ropenssl -rbase64 -rzlib -rstringio -rjson -rtmpdir -rdigest -e ${quoted}`,
        ],
        environment: [
          { name: "HONEYBADGER_REPORT_DATA", value: "false" },
          { name: "SCOUT_MONITOR", value: "false" },
          { name: "ERASURE_BUNDLE_URL", value: url },
          { name: "ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM", value: input.publicPem },
        ],
      },
    ],
  };
  const bytes = JSON.stringify(overrides);
  return { overrides, bytes, length: Buffer.byteLength(bytes) };
}
export function makeTaskOverrides(input: Parameters<typeof measureTaskOverrides>[0]) {
  const result = measureTaskOverrides(input);
  if (result.length > 8192) throw new OverrideBudgetError(result.length);
  return result;
}
async function main() {
  const args = parseArgs({
    options: {
      mode: { type: "string" },
      revision: { type: "string" },
      container: { type: "string" },
      "public-key": { type: "string" },
      "recipient-sha": { type: "string" },
      candidates: { type: "string" },
      "candidate-sha": { type: "string" },
      authority: { type: "string" },
      "authority-sha": { type: "string" },
      bundle: { type: "string" },
      "bundle-sha": { type: "string" },
      "bundle-url-file": { type: "string" },
      out: { type: "string" },
    },
  }).values;
  const mode = z.enum(["bundle", "overrides"]).parse(args.mode);
  const publicPem = await readFile(z.string().parse(args["public-key"]), "utf8");
  if (transportSha(publicPem) !== args["recipient-sha"]) refuse("TASK_RECIPIENT_PIN_MISMATCH");
  if (mode === "bundle") {
    const revision = z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .parse(args.revision);
    const candidateBytes = await readFile(z.string().parse(args.candidates), "utf8"),
      authorityBytes = await readFile(z.string().parse(args.authority), "utf8");
    if (
      transportSha(candidateBytes) !== args["candidate-sha"] ||
      transportSha(authorityBytes) !== args["authority-sha"]
    )
      refuse("TASK_INPUT_PIN_MISMATCH");
    const run = promisify(execFile);
    try {
      await run("git", ["fetch", "origin", "main"], {
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      await run("git", ["merge-base", "--is-ancestor", revision, "origin/main"]);
    } catch {
      refuse("TASK_SOURCE_NOT_ON_MAIN");
    }
    const sources = await Promise.all(
      files.map(
        async (name) =>
          (await run("git", ["show", `${revision}:scripts/${name}`], { maxBuffer: 1024 * 1024 }))
            .stdout,
      ),
    );
    const [bootstrap, support, evidence] = sources;
    if (bootstrap === undefined || support === undefined || evidence === undefined)
      refuse("TASK_SOURCE_MISSING");
    const bytes = buildTaskBundle({
      revision,
      publicPem,
      key: suppressionKey(process.env),
      candidateBytes,
      authorityBytes,
      sources: [bootstrap, support, evidence],
    });
    const out = z.string().parse(args.out);
    await writeFile(out, bytes, { mode: 0o600, flag: "wx" });
    const receipt = {
      version: 1,
      revision,
      bundleSha256: transportSha(bytes),
      bundleBytes: bytes.length,
      recipientFileSha256: transportSha(publicPem),
      recipientSpkiSha256: recipientFingerprint(publicPem),
      candidateSha256: transportSha(candidateBytes),
      authoritySha256: transportSha(authorityBytes),
    };
    await writeFile(`${out}.receipt.json`, JSON.stringify(receipt, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    console.log(JSON.stringify({ event: "rails_bundle_prepared", ...receipt }));
  } else {
    const bytes = await readFile(z.string().parse(args.bundle));
    if (transportSha(bytes) !== args["bundle-sha"]) refuse("TASK_BUNDLE_PIN_MISMATCH");
    const bundle = z
      .object({ version: z.literal(1), recipientSha256: z.string() })
      .parse(JSON.parse(gunzipSync(bytes).toString("utf8")));
    if (bundle.recipientSha256 !== recipientFingerprint(publicPem))
      refuse("TASK_BUNDLE_RECIPIENT_MISMATCH");
    const result = makeTaskOverrides({
      bundleSha: transportSha(bytes),
      bundleUrl: (await readFile(z.string().parse(args["bundle-url-file"]), "utf8")).trim(),
      publicPem,
      container: z.string().parse(args.container),
    });
    await writeFile(z.string().parse(args.out), result.bytes + "\n", { mode: 0o600, flag: "wx" });
    console.log(
      JSON.stringify({
        event: "rails_task_overrides_prepared",
        bytes: result.length,
        bundleSha256: transportSha(bytes),
      }),
    );
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(
      JSON.stringify({
        event: "rails_task_prepare_failed",
        code: errorCode(error),
        ...(error instanceof OverrideBudgetError
          ? { requiredBytes: error.bytes, limitBytes: 8192 }
          : {}),
      }),
    );
    process.exitCode = 1;
  });
