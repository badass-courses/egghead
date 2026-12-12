import { parseArgs } from "node:util";
import { readFile, writeFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { decryptTransport, transportLineFromCapture, transportSha } from "./erasure-cb-transport";
import { errorCode, refuse } from "./erasure-cb-evidence";

export async function decryptRailsFile(input: {
  capture: string;
  privateKey: string;
  out: string;
}) {
  const envelope = transportLineFromCapture(await readFile(input.capture, "utf8"));
  const keyStat = await stat(input.privateKey);
  const directory = await stat(dirname(input.out));
  if (!keyStat.isFile() || (keyStat.mode & 0o077) !== 0) refuse("PRIVATE_KEY_PERMISSIONS_REQUIRED");
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0)
    refuse("PRIVATE_OUTPUT_DIRECTORY_REQUIRED");
  const bytes = decryptTransport(envelope, await readFile(input.privateKey, "utf8"));
  await writeFile(input.out, bytes, { flag: "wx", mode: 0o600 });
  return transportSha(bytes);
}
async function main() {
  const args = parseArgs({
    options: {
      capture: { type: "string" },
      "private-key": { type: "string" },
      out: { type: "string" },
    },
  }).values;
  const digest = await decryptRailsFile({
    capture: z.string().parse(args.capture),
    privateKey: z.string().parse(args["private-key"]),
    out: z.string().parse(args.out),
  });
  console.log(JSON.stringify({ event: "rails_evidence_decrypted", sha256: digest }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(
      JSON.stringify({ event: "rails_evidence_decrypt_failed", code: errorCode(error) }),
    );
    process.exitCode = 1;
  });
