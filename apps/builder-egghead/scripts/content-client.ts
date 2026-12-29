import { createHash, randomUUID } from "node:crypto";
import { constants, openAsBlob } from "node:fs";
import { link, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";

const commands = {
  login: { command: "login", description: "Approve a device in your browser." },
  call: {
    command: "call <tool> <file.json>",
    description: "Send a JSON object to a content tool.",
  },
  upload: {
    command: "upload <file> --post <id>",
    description: "Upload or resume a video for a post.",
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
    if (!stats.isFile() || stats.nlink !== 1 || stats.uid !== process.getuid?.())
      fail("PrivateFile", "Use a regular private file owned by this user.");
    await file.chmod(0o600);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

async function request(url: string, init: RequestInit = {}, token?: string) {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", "Bearer " + token);
  return fetch(url, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(90_000) });
}

async function login(origin: string, path: string, prompt: Print) {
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
      const temp = path + "." + randomUUID();
      await writeFile(temp, token, { mode: 0o600, flag: "wx" });
      try {
        await rename(temp, path);
      } catch (error) {
        await unlink(temp);
        throw error;
      }
      return { signedIn: true, expiresIn: z.number().parse(result.expires_in) };
    }
    if (result.error !== "authorization_pending")
      fail("LoginFailed", "Approval failed or expired. Start login again.", commands.login);
    return poll();
  }
  return poll();
}

async function savedToken(path: string) {
  try {
    const value = (await readPrivate(path)).trim();
    if (value) return value;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  return fail("LoginRequired", "Sign in to this builder first.", commands.login);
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

async function prepareVideo(
  origin: string,
  dir: string,
  token: string,
  path: string,
  post: string,
) {
  const clip = await openAsBlob(path);
  if (!clip.size) fail("InputFile", "Choose a nonempty video file.", commands.upload);
  const digest = createHash("sha256").update(JSON.stringify([origin, post]));
  await clip.stream().pipeTo(
    new WritableStream({
      write(chunk) {
        digest.update(chunk);
      },
    }),
  );
  const receipt = join(dir, "upload-" + digest.digest("hex") + ".json");
  try {
    return progress.parse(JSON.parse(await readPrivate(receipt)));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }

  const sign = await request(
    origin + "/api/uploads/signed-url?objectName=" + encodeURIComponent(basename(path)),
    {},
    token,
  );
  authorized(sign);
  if (!sign.ok) throw new Error();
  const { publicUrl, signedUrl } = z
    .object({
      publicUrl: z.url().startsWith("https://"),
      signedUrl: z.url().startsWith("https://"),
    })
    .parse(await sign.json());
  if (signedUrl.split("?")[0] !== publicUrl) throw new Error();
  // Only the signed PUT goes to storage. The bearer token stays on the builder.
  const put = await fetch(signedUrl, { method: "PUT", body: clip, redirect: "error" });
  if (!put.ok) throw new Error();

  const saved = { url: publicUrl, idempotencyKey: randomUUID() };
  // Finish the file before making it visible. Concurrent uploads share the winning receipt.
  const temp = receipt + "." + randomUUID();
  await writeFile(temp, JSON.stringify(saved), { mode: 0o600, flag: "wx" });
  try {
    await link(temp, receipt);
    return saved;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    return progress.parse(JSON.parse(await readPrivate(receipt)));
  } finally {
    await unlink(temp);
  }
}

async function upload(origin: string, dir: string, token: string, path: string, post: string) {
  try {
    const listed = await mcp(origin, token);
    const tools = z.array(z.object({ name: z.string() })).parse(listed.tools);
    if (!tools.some(({ name }) => name === "publish_post"))
      fail("PublishingOff", "The builder needs all four publishing settings before upload.");
    const parent = await mcp(origin, token, "get_post", { id: post });
    if (parent.id !== post) fail("NotFound", "Check the post ID and your editor permissions.");
    const { url, idempotencyKey } = await prepareVideo(origin, dir, token, path, post);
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
    authorized(result);
    if (!result.ok) throw new Error();
    return z
      .object({ success: z.literal(true), videoResourceId: z.string().min(1) })
      .parse(await result.json());
  } catch (error) {
    if (error instanceof Refusal) throw error;
    return fail(
      "UploadInterrupted",
      "Check the file and connection. Retry with the same file and post on this machine.",
      commands.upload,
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
        const keyed = (first === "create_post" || first === "create_draft") && input.idempotencyKey;
        return fail(
          "RequestFailed",
          keyed
            ? "No reply confirmed. Repeat the same call with the same idempotencyKey."
            : "No reply confirmed. Read the current content before repeating a write.",
          commands.call,
        );
      }
    }
    const post = params[2];
    if (verb === "upload" && first && second === "--post" && post && params.length === 3) {
      token = await savedToken(path);
      return done(await upload(origin, dir, token, first, post));
    }
    if (verb !== "logout" || params.length) fail("Usage", "Check the command and its arguments.");
    token = await savedToken(path);
    const response = await request(origin + "/oauth/revoke", { method: "POST" }, token);
    if (response.status !== 204)
      fail(
        "LogoutFailed",
        "Revocation was not confirmed. The local token is still saved.",
        commands.logout,
      );
    await unlink(path);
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
