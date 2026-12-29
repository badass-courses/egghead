import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

const commands = {
  login: { command: "login", description: "Approve a device in your browser." },
  call: {
    command: "call <tool> <file.json>",
    description: "Send a JSON object to a content tool.",
  },
  upload: {
    command: "upload <file> --post <id> [--new] [--replace-published]",
    description:
      "Resume by default. Use --new to start over and --replace-published to allow a non-draft post.",
  },
  logout: { command: "logout", description: "Revoke and remove the saved token." },
};
const help = { command: "--help", description: "List the content commands." };
const json = z.record(z.string(), z.unknown());
type Reply = Record<string, unknown>;
type Print = (line: string) => void;

class Refusal extends Error {
  constructor(
    readonly detail: Reply,
    readonly next = help,
  ) {
    super();
  }
}
function fail(code: string, message: string, next = help): never {
  throw new Refusal({ code, message }, next);
}

function location() {
  const url = new URL(process.env.EGGHEAD_BUILDER_URL ?? "https://builder.egghead.io");
  if (url.protocol !== "https:" || url.href !== url.origin + "/")
    fail("InvalidOrigin", "Set EGGHEAD_BUILDER_URL to the trusted HTTPS builder origin.");
  const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return { origin: url.origin, dir: join(root, "egghead", url.host) };
}

async function readPrivate(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.uid !== process.getuid?.())
      fail("PrivateFile", "Use a regular private file owned by this user.");
    await file.chmod(0o600);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

async function writePrivate(path: string, data: string, replace: boolean) {
  const temp = path + "." + randomUUID();
  await writeFile(temp, data, { mode: 0o600, flag: "wx" });
  try {
    if (replace) await rename(temp, path);
    else await link(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function request(url: string, init: RequestInit = {}, token?: string) {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", "Bearer " + token);
  return fetch(url, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(90_000) });
}

const tokenAdvice =
  "may already have expired (30 days after sign-in at the latest), and a new login replaces the file.";

async function revoke(origin: string, token: string) {
  try {
    const response = await request(origin + "/oauth/revoke", { method: "POST" }, token);
    return response.status === 204;
  } catch {
    return false;
  }
}

async function login(origin: string, path: string, prompt: Print) {
  const previous = await optionalToken(path);
  const started = await request(origin + "/oauth/device/code", { method: "POST" });
  if (!started.ok)
    fail(
      "DeviceUnavailable",
      "Could not start sign-in. Wait a minute before trying again.",
      commands.login,
    );
  const grant = z
    .object({
      device_code: z.string().min(1),
      user_code: z.string().min(1),
      expires_in: z.number().positive(),
      interval: z.number().positive(),
    })
    .parse(await started.json());
  const expires = Date.now() + grant.expires_in * 1000;
  prompt(JSON.stringify({ verification_uri: origin + "/activate", user_code: grant.user_code }));
  const body = new URLSearchParams({
    device_code: grant.device_code,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  async function poll(): Promise<Reply> {
    if (Date.now() + grant.interval * 1000 >= expires)
      fail("LoginFailed", "Approval timed out. Start login again.", commands.login);
    await new Promise((resolve) => setTimeout(resolve, grant.interval * 1000));
    const response = await request(origin + "/oauth/token", { method: "POST", body });
    const result = json.parse(await response.json());
    if (response.ok) {
      const token = z.string().uuid().parse(result.access_token);
      const expiresIn = z.number().parse(result.expires_in);
      await writePrivate(path, token, true);
      const signedIn = { signedIn: true, expiresIn };
      if (!previous || previous === token) return signedIn;
      const previousTokenRevoked = await revoke(origin, previous);
      return {
        ...signedIn,
        previousTokenRevoked,
        ...(!previousTokenRevoked && { message: "The previous token " + tokenAdvice }),
      };
    }
    if (result.error !== "authorization_pending")
      fail("LoginFailed", "Approval failed or expired. Start login again.", commands.login);
    return poll();
  }
  return poll();
}

async function optionalToken(path: string) {
  try {
    const value = (await readPrivate(path)).trim();
    if (value) return value;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  return undefined;
}

async function savedToken(path: string) {
  return (
    (await optionalToken(path)) ??
    fail("LoginRequired", "Sign in to this builder first.", commands.login)
  );
}

async function inputFile(path: string) {
  try {
    return json.parse(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return fail("InputFile", "Provide a readable file containing one JSON object.", commands.call);
  }
}

function authorized(response: Response) {
  if (response.status === 401)
    fail("LoginRequired", "Check your editor access and sign in again.", commands.login);
  if (response.status === 403) fail("Forbidden", "Use an account allowed to edit this post.");
}

async function mcp(origin: string, token: string, name?: string, args?: Reply) {
  const response = await request(
    origin + "/api/content-mcp",
    {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-11-25",
        "X-Actor-Label": "content-cli",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: name ? "tools/call" : "tools/list",
        params: name ? { name, arguments: args } : {},
      }),
    },
    token,
  );
  authorized(response);
  if (!response.ok) throw new Error();
  const payload = json.parse(await response.json());
  const result = json.parse(payload.result);
  if (result.isError) {
    const [part] = z.array(z.object({ text: z.string() })).parse(result.content);
    if (!part || part.text === "Unknown content capability")
      fail("UnknownTool", "Check the tool name and the publishing settings.");
    throw new Refusal(json.parse(JSON.parse(part.text)), commands.call);
  }
  return name ? json.parse(result.structuredContent) : result;
}

const progress = z.object({
  url: z.url().startsWith("https://"),
  idempotencyKey: z.string().uuid(),
});

function uploadOptions(args: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        post: { type: "string" },
        new: { type: "boolean" },
        "replace-published": { type: "boolean" },
      },
    });
    const [path] = positionals;
    if (path && positionals.length === 1 && values.post)
      return { path, post: values.post, fresh: values.new, replace: values["replace-published"] };
  } catch {
    // Report usage without echoing the supplied arguments.
  }
  return fail("Usage", "Check the file, --post ID and upload options.", commands.upload);
}
type Upload = ReturnType<typeof uploadOptions>;

function unreadable(): never {
  return fail("InputFile", "Choose a readable video file.", commands.upload);
}

function receiptFailure(action: "write" | "remove"): never {
  return fail(
    "PrivateFile",
    `Cannot ${action} the upload receipt. Check disk space and folder permissions before retrying.`,
    commands.upload,
  );
}

async function savedUpload(receipt: string) {
  try {
    return progress.parse(JSON.parse(await readPrivate(receipt)));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    return fail(
      "PrivateFile",
      "Cannot read the upload receipt. Check get_post before using --new.",
      commands.upload,
    );
  }
}

function checkUploadResponse(response: Response, step: string) {
  authorized(response);
  if (!response.ok)
    throw new Refusal(
      {
        code: "UploadInterrupted",
        status: response.status,
        message: step + " returned HTTP " + response.status + ".",
      },
      commands.upload,
    );
}

async function uploadAddress(origin: string, token: string, path: string) {
  const sign = await request(
    origin + "/api/uploads/signed-url?objectName=" + encodeURIComponent(basename(path)),
    {},
    token,
  );
  checkUploadResponse(sign, "Requesting the upload address");
  const { publicUrl, signedUrl } = z
    .object({
      publicUrl: z.url().startsWith("https://"),
      signedUrl: z.url().startsWith("https://"),
    })
    .parse(await sign.json());
  if (signedUrl.split("?")[0] !== publicUrl) throw new Error();
  return { publicUrl, signedUrl };
}

async function putVideo(signedUrl: string, clip: FileHandle, size: number) {
  // Only the signed PUT goes to storage. The bearer token stays on the builder.
  const init = {
    method: "PUT",
    headers: { "Content-Length": String(size) },
    // Node and the DOM declare different reader types for the same built-in stream.
    body: z.instanceof(ReadableStream).parse(clip.readableWebStream()),
    duplex: "half",
    redirect: "error",
  } as const;
  const put = await fetch(signedUrl, init);
  if (!put.ok)
    throw new Refusal(
      {
        code: "StorageRefused",
        status: put.status,
        message: "Storage refused the file. Check the HTTP status before retrying.",
      },
      commands.upload,
    );
}

async function prepareVideo(
  origin: string,
  dir: string,
  token: string,
  { path, post, fresh }: Upload,
  beforePut: (receipt: string) => Promise<void>,
) {
  const clip = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(unreadable);
  try {
    const { size, mtimeMs, ctimeMs } = await clip.stat().catch(unreadable);
    if (!size || size > 5_000_000_000)
      fail("InputFile", "Choose a nonempty video file up to 5 GB.", commands.upload);
    const digest = createHash("sha256").update(JSON.stringify([origin, post]));
    try {
      // Positional reads leave the same file open at byte zero for the PUT.
      for await (const chunk of clip.createReadStream({ start: 0, autoClose: false }))
        digest.update(chunk);
    } catch {
      return unreadable();
    }
    const receipt = join(dir, "upload-" + digest.digest("hex") + ".json");
    const existing = !fresh && (await savedUpload(receipt));
    if (existing) return existing;
    const { publicUrl, signedUrl } = await uploadAddress(origin, token, path);
    await beforePut(receipt);
    await putVideo(signedUrl, clip, size);
    const after = await clip.stat();
    if (after.mtimeMs !== mtimeMs || after.ctimeMs !== ctimeMs)
      fail(
        "InputFile",
        "The video changed during upload. Retry with the finished file.",
        commands.upload,
      );
    const saved = { url: publicUrl, idempotencyKey: randomUUID() };
    // A fresh upload replaces the receipt before notification. Ordinary retries share the first one.
    try {
      await writePrivate(receipt, JSON.stringify(saved), Boolean(fresh));
      return saved;
    } catch (error) {
      if (!fresh && error instanceof Error && "code" in error && error.code === "EEXIST") {
        const winner = await savedUpload(receipt);
        if (winner) return winner;
      }
      return receiptFailure("write");
    }
  } finally {
    await clip.close();
  }
}

async function upload(origin: string, dir: string, token: string, options: Upload) {
  const { path, post, replace, fresh } = options;
  let retryWithNew = fresh;
  async function checkPost() {
    const parent = await mcp(origin, token, "get_post", { id: post });
    if (parent.id !== post) fail("NotFound", "Check the post ID and your editor permissions.");
    if (!replace && json.safeParse(parent.fields).data?.state !== "draft")
      fail(
        "NotDraft",
        "Check get_post. To replace a video outside a draft, use --replace-published.",
        commands.upload,
      );
  }
  try {
    const listed = await mcp(origin, token);
    const tools = z.array(z.object({ name: z.string() })).parse(listed.tools);
    if (!tools.some(({ name }) => name === "publish_post"))
      fail("PublishingOff", "The builder needs all four publishing settings before upload.");
    await checkPost();
    const { url, idempotencyKey } = await prepareVideo(
      origin,
      dir,
      token,
      options,
      async (receipt) => {
        if (!fresh) return;
        // From this point on, a normal retry must never resume the previous video.
        await rm(receipt, { force: true }).catch(() => receiptFailure("remove"));
        retryWithNew = false;
      },
    );
    await checkPost();
    const result = await request(
      origin + "/api/uploads/new",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey,
          file: { url, name: basename(path) },
          metadata: { parentResourceId: post },
        }),
      },
      token,
    );
    checkUploadResponse(result, "Submitting the upload");
    return z
      .object({ success: z.literal(true), videoResourceId: z.string().min(1) })
      .parse(await result.json());
  } catch (error) {
    const refusal =
      error instanceof Refusal
        ? error
        : new Refusal(
            { code: "UploadInterrupted", message: "Check the connection." },
            commands.upload,
          );
    if (!fresh && refusal.detail.code !== "UploadInterrupted") throw refusal;
    const advice = fresh
      ? "Check get_post first. To resume, repeat " +
        (retryWithNew ? "with" : "without") +
        " --new on this machine."
      : "Retry with the same file and post on this machine.";
    throw new Refusal(
      { ...refusal.detail, message: refusal.detail.message + " " + advice },
      refusal.next,
    );
  }
}

export async function runContent(args: string[], out: Print, prompt: Print) {
  const [verb, ...params] = args;
  const command = Object.keys(commands).find((name) => name === verb) ?? "help";
  let token = "";
  function send(value: Reply) {
    const text = JSON.stringify({ command, ...value });
    out(token ? text.replaceAll(token, "[redacted]") : text);
  }
  function done(result: Reply, next = [commands.call, commands.logout]) {
    send({ ok: true, result, next_actions: next });
    return 0;
  }
  try {
    if (!verb || verb === "--help" || params.includes("--help"))
      return done({ commands: Object.values(commands) }, [commands.login]);
    const { origin, dir } = location();
    const path = join(dir, "token");
    if (verb === "login" && !params.length) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return done(await login(origin, path, prompt));
    }
    const [first, second] = params;
    if (verb === "call" && first && second && params.length === 2) {
      token = await savedToken(path);
      const input = await inputFile(second);
      try {
        return done(await mcp(origin, token, first, input));
      } catch (error) {
        if (error instanceof Refusal) throw error;
        let advice = "Read the current content before repeating a write.";
        if (first === "create_draft") {
          advice = "Check list_posts first.";
          if (input.idempotencyKey)
            advice += " In publishing mode, retry with the same idempotencyKey.";
        } else if (first === "create_post" && input.idempotencyKey) {
          advice = "Repeat the same call with the same idempotencyKey.";
        }
        return fail("RequestFailed", "No reply confirmed. " + advice, commands.call);
      }
    }
    if (verb === "upload") {
      const options = uploadOptions(params);
      token = await savedToken(path);
      return done(await upload(origin, dir, token, options));
    }
    if (verb !== "logout" || params.length) fail("Usage", "Check the command and its arguments.");
    token = await savedToken(path);
    if (!(await revoke(origin, token)))
      fail(
        "LogoutFailed",
        "Revocation was not confirmed. The local file was kept. The token " + tokenAdvice,
        commands.logout,
      );
    if ((await optionalToken(path)) === token) await unlink(path);
    return done({ revoked: true }, [commands.login]);
  } catch (error) {
    const failure =
      error instanceof Refusal
        ? error
        : new Refusal({
            code: "RequestFailed",
            message: "Check local files and the builder connection. No response was confirmed.",
          });
    send({
      ok: false,
      error: failure.detail,
      fix: failure.detail.message,
      next_actions: [failure.next],
    });
    return 1;
  }
}
