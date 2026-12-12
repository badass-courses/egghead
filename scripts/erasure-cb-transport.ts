import {
  constants,
  createHash,
  createDecipheriv,
  createPublicKey,
  createPrivateKey,
  privateDecrypt,
  createCipheriv,
  randomBytes,
  hkdfSync,
} from "node:crypto";
import { gzipSync } from "node:zlib";
import { z } from "zod";
export function transportSha(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}
const sha = transportSha;
import { refuse } from "./erasure-cb-evidence";

export const TRANSPORT_PURPOSE = "egghead-erasure-rails-transport-v1";
export const TASK_INPUT_PURPOSE = "rails-task-input-v1";
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const candidateHandoffSchema = z
  .object({ version: z.literal(2), hmacs: z.array(digest) })
  .strict();
import {
  parseCompletedAuthority,
  authorityValidationInstant,
} from "./erasure-cb-authority-contract";
const envelopeSchema = z
  .object({
    version: z.literal(1),
    algorithm: z.literal("RSA-3072-OAEP-SHA256+AES-256-GCM"),
    recipientSha256: digest,
    plaintextSha256: digest,
    wrappedKey: z.string(),
    iv: z.string().regex(/^[a-f0-9]{24}$/),
    tag: z.string().regex(/^[a-f0-9]{32}$/),
    ciphertext: z.string(),
  })
  .strict();
function base64(value: string) {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) refuse("TRANSPORT_BASE64_INVALID");
  return bytes;
}
export function suppressionKey(env: Readonly<Record<string, string | undefined>>): string {
  const primary = env["ERASURE_SUPPRESSION_HMAC_KEY"],
    legacy = env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  if (primary !== undefined && legacy !== undefined && primary !== legacy)
    refuse("SUPPRESSION_KEY_ENV_CONFLICT");
  const key = primary ?? legacy;
  if (!key) refuse("SUPPRESSION_KEY_REQUIRED");
  return key;
}
export function recipientFingerprint(pem: string) {
  if (!pem.startsWith("-----BEGIN PUBLIC KEY-----")) refuse("RECIPIENT_PUBLIC_KEY_FORMAT_INVALID");
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails?.modulusLength !== 3072)
    refuse("RECIPIENT_RSA_3072_REQUIRED");
  if (key.export({ type: "spki", format: "pem" }).toString() !== pem)
    refuse("RECIPIENT_PUBLIC_KEY_FORMAT_INVALID");
  return sha(key.export({ type: "spki", format: "der" }));
}
function parseTransportEnvelope(line: string) {
  const envelope = envelopeSchema.parse(JSON.parse(base64(line).toString("utf8")));
  if (base64(envelope.wrappedKey).length !== 384) refuse("TRANSPORT_WRAPPED_KEY_INVALID");
  if (base64(envelope.ciphertext).length === 0) refuse("TRANSPORT_CIPHERTEXT_EMPTY");
  return envelope;
}
export function decryptTransport(line: string, privatePem: string): Buffer {
  const envelope = parseTransportEnvelope(line.trim());
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails?.modulusLength !== 3072)
    refuse("RECIPIENT_RSA_3072_REQUIRED");
  const publicPem = createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
  if (recipientFingerprint(publicPem) !== envelope.recipientSha256)
    refuse("TRANSPORT_RECIPIENT_MISMATCH");
  const wrapped = base64(envelope.wrappedKey);
  const contentKey = privateDecrypt(
    { key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    wrapped,
  );
  if (contentKey.length !== 32) refuse("TRANSPORT_CONTENT_KEY_INVALID");
  const decipher = createDecipheriv("aes-256-gcm", contentKey, Buffer.from(envelope.iv, "hex"));
  decipher.setAAD(
    Buffer.from([TRANSPORT_PURPOSE, envelope.recipientSha256, envelope.plaintextSha256].join("\0")),
  );
  decipher.setAuthTag(Buffer.from(envelope.tag, "hex"));
  const plaintext = Buffer.concat([decipher.update(base64(envelope.ciphertext)), decipher.final()]);
  if (sha(plaintext) !== envelope.plaintextSha256) refuse("TRANSPORT_PLAINTEXT_SHA_MISMATCH");
  // Only the existing symmetric, purpose-separated Rails envelope leaves this helper.
  z.object({
    iv: z.string().regex(/^[a-f0-9]{24}$/),
    tag: z.string().regex(/^[a-f0-9]{32}$/),
    ciphertext: z.string().regex(/^[a-f0-9]+$/),
  })
    .strict()
    .parse(JSON.parse(plaintext.toString("utf8")));
  return plaintext;
}
export function sealTaskInput(input: {
  candidateBytes: string;
  authorityBytes: string;
  publicPem: string;
  key: string;
  validationNowMs?: number;
}) {
  const validationNowMs = authorityValidationInstant(input.validationNowMs);
  const candidates = candidateHandoffSchema.parse(JSON.parse(input.candidateBytes));
  if (new Set(candidates.hmacs).size !== candidates.hmacs.length)
    refuse("CANDIDATE_HANDOFF_DUPLICATE");
  const authority = parseCompletedAuthority(input.authorityBytes, validationNowMs);
  if (authority.receipt.candidateSha256 !== sha(input.candidateBytes))
    refuse("AUTHORITY_RECEIPT_CANDIDATE_MISMATCH");
  if (
    Object.values(authority.receipt.held).reduce((a, b) => a + b, 0) + authority.records.length !==
    candidates.hmacs.length
  )
    refuse("AUTHORITY_RECEIPT_COVERAGE_MISMATCH");
  const records = authority.records.toSorted((a, b) => a.hmac.localeCompare(b.hmac));
  if (
    new Set(records.map((r) => r.hmac)).size !== records.length ||
    records.some((r) => !candidates.hmacs.includes(r.hmac))
  )
    refuse("AUTHORITY_HANDOFF_SCOPE_INVALID");
  // Preserve the exact pinned input bytes. The private bundle removes any need
  // for a bespoke compact binary protocol or lossy date reconstruction.
  const payload = Buffer.from(
    JSON.stringify({
      version: 1,
      candidateBytes: input.candidateBytes,
      authorityBytes: input.authorityBytes,
      candidateSha256: sha(input.candidateBytes),
      authoritySha256: sha(input.authorityBytes),
      recipientSha256: recipientFingerprint(input.publicPem),
    }),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(hkdfSync("sha256", input.key, "egghead-erasure-cb-v1", TASK_INPUT_PURPOSE, 32)),
    iv,
  );
  cipher.setAAD(Buffer.from(TASK_INPUT_PURPOSE));
  const encrypted = Buffer.concat([cipher.update(gzipSync(payload, { level: 9 })), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}
const headerSchema = z
  .object({
    event: z.literal("rails_evidence_transport"),
    version: z.literal(1),
    count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    sha256: digest,
  })
  .strict();
const chunkSchema = z
  .object({
    event: z.literal("rails_evidence_chunk"),
    version: z.literal(1),
    index: z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
    count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    data: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();
export function transportLineFromCapture(bytes: string): string {
  let text = bytes;
  try {
    const capture = z
      .object({ events: z.array(z.object({ message: z.string() })) })
      .safeParse(JSON.parse(bytes));
    if (capture.success) text = capture.data.events.map((event) => event.message).join("\n");
  } catch {
    // Raw logs may contain several JSON records and unrelated profile noise.
  }
  let header: z.infer<typeof headerSchema> | undefined;
  const chunks: z.infer<typeof chunkSchema>[] = [];
  let hasUnframedEnvelope = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    // A legacy recipient envelope is not profile noise, even if it is malformed.
    // Detect it independently of frame order and refuse mixed evidence before crypto.
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(line)) {
      try {
        const legacy = z.object({ algorithm: z.literal("RSA-3072-OAEP-SHA256+AES-256-GCM") });
        if (legacy.safeParse(JSON.parse(Buffer.from(line, "base64").toString("utf8"))).success)
          hasUnframedEnvelope = true;
      } catch {
        // Non-envelope startup text remains ignorable.
      }
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      if (line.includes('"rails_evidence_transport"')) refuse("TRANSPORT_HEADER_INVALID");
      if (line.includes('"rails_evidence_chunk"')) refuse("TRANSPORT_CHUNK_INVALID");
      continue;
    }
    const tag = z.object({ event: z.string() }).safeParse(value);
    if (
      !tag.success ||
      !["rails_evidence_transport", "rails_evidence_chunk"].includes(tag.data.event)
    )
      continue;
    if (Buffer.byteLength(raw) + 1 > 150_000) refuse("TRANSPORT_LINE_TOO_LARGE");
    if (tag.data.event === "rails_evidence_transport") {
      const parsed = headerSchema.safeParse(value);
      if (!parsed.success) refuse("TRANSPORT_HEADER_INVALID");
      if (header) refuse("TRANSPORT_HEADER_DUPLICATE");
      header = parsed.data;
    } else {
      const parsed = chunkSchema.safeParse(value);
      if (!parsed.success) refuse("TRANSPORT_CHUNK_INVALID");
      chunks.push(parsed.data);
    }
  }
  if (hasUnframedEnvelope && (header || chunks.length > 0)) refuse("TRANSPORT_MIXED_CAPTURE");
  if (!header) refuse("TRANSPORT_HEADER_MISSING");
  const indexes = new Set<number>();
  for (const chunk of chunks) {
    if (indexes.has(chunk.index)) refuse("TRANSPORT_CHUNK_DUPLICATE");
    indexes.add(chunk.index);
    if (chunk.count !== header.count) refuse("TRANSPORT_CHUNK_COUNT_MISMATCH");
  }
  if (chunks.length > header.count) refuse("TRANSPORT_CHUNK_EXTRA");
  if (chunks.some((chunk) => chunk.index < 0 || chunk.index >= header.count))
    refuse("TRANSPORT_CHUNK_INDEX_INVALID");
  if (chunks.length < header.count) refuse("TRANSPORT_CHUNK_MISSING");
  const line = chunks
    .toSorted((a, b) => a.index - b.index)
    .map((chunk) => chunk.data)
    .join("");
  if (Buffer.byteLength(line) !== header.bytes) refuse("TRANSPORT_BYTE_COUNT_MISMATCH");
  if (sha(line) !== header.sha256) refuse("TRANSPORT_SHA_MISMATCH");
  parseTransportEnvelope(line);
  return line;
}
