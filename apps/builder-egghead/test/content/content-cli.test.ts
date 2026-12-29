import {
  chmod,
  link,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runContent } from "../../scripts/content-client";

const origin = "https://builder.test";
const token = randomUUID();
const request = vi.fn<typeof fetch>();
let root: string;
let output: string[];
let prompts: string[];
const run = async (...args: string[]) => {
  output = [];
  prompts = [];
  const code = await runContent(
    args,
    (line) => output.push(line),
    (line) => prompts.push(line),
  );
  expect(output).toHaveLength(1);
  expect([...output, ...prompts].join(" ")).not.toContain(token);
  const result = JSON.parse(output[0] ?? "");
  expect(code).toBe(result.ok ? 0 : 1);
  return result;
};
const login = async (revoke?: typeof fetch) => {
  request
    .mockResolvedValueOnce(
      Response.json({
        device_code: "private-device-code",
        user_code: "test-code",
        verification_uri: origin + "/activate",
        expires_in: 600,
        interval: 1,
      }),
    )
    .mockResolvedValueOnce(Response.json({ error: "authorization_pending" }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ access_token: token, expires_in: 600 }));
  if (revoke) request.mockImplementationOnce(revoke);
  const pending = run("login");
  await vi.waitFor(() => expect(prompts).toHaveLength(1));
  expect(prompts[0]).toContain(origin + "/activate");
  expect(prompts[0]).toContain("test-code");
  expect(prompts[0]).not.toContain("private-device-code");
  await vi.advanceTimersByTimeAsync(2100);
  const result = await pending;
  expect(result).toMatchObject({ ok: true });
  expect(String(request.mock.calls[1]?.[1]?.body)).toContain("device_code=private-device-code");
  request.mockClear();
  return result.result;
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "content-cli-"));
  vi.stubEnv("XDG_CONFIG_HOME", root);
  vi.stubEnv("EGGHEAD_BUILDER_URL", origin);
  vi.stubGlobal("fetch", request.mockReset());
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

it("exchanges a device code, keeps the file private, and revokes before removing it", async () => {
  await login();
  const path = join(root, "egghead", "builder.test", "token");
  await chmod(path, 0o644);
  await login();
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await readFile(path, "utf8")).trim()).toBe(token);
  await chmod(path, 0o644);
  request.mockRejectedValueOnce(new Error("network " + token));
  expect(await run("logout")).toMatchObject({ ok: false });
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  request.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await run("logout")).toMatchObject({ ok: true });
  expect(request.mock.lastCall?.[0]).toBe(origin + "/oauth/revoke");
  expect(new Headers(request.mock.lastCall?.[1]?.headers).get("authorization")).toBe(
    "Bearer " + token,
  );
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([204, 401, 503, 0])(
  "saves the new token first and reports the previous revocation (%i)",
  async (status) => {
    await login();
    const path = join(root, "egghead", "builder.test", "token");
    const previous = randomUUID();
    await writeFile(path, previous);
    let saved = "";
    let bearer = "";
    let address = "";
    const result = await login(async (url, init) => {
      saved = await readFile(path, "utf8");
      bearer = new Headers(init?.headers).get("Authorization") ?? "";
      address = String(url);
      if (!status) throw new Error("network " + previous);
      return new Response(null, { status });
    });
    expect(saved).toBe(token);
    expect(address).toBe(origin + "/oauth/revoke");
    expect(bearer).toBe("Bearer " + previous);
    expect(result).toMatchObject({ signedIn: true, previousTokenRevoked: status === 204 });
    if (status !== 204)
      expect(result.message).toMatch(/previous token.*expired.*30 days.*login.*replaces/i);
    expect([...output, ...prompts].join(" ")).not.toContain(previous);
    expect(await readFile(path, "utf8")).toBe(token);
  },
);

it("keeps the file on a 401 and preserves a more recent login on a confirmed logout", async () => {
  await login();
  const path = join(root, "egghead", "builder.test", "token");
  request.mockResolvedValueOnce(Response.json({ error: "invalid_token" }, { status: 401 }));
  expect(await run("logout")).toMatchObject({
    error: { code: "LogoutFailed" },
    fix: expect.stringMatching(/expired.*30 days.*login.*replaces/i),
  });
  expect(await readFile(path, "utf8")).toBe(token);
  const newer = randomUUID();
  request.mockImplementationOnce(async () => {
    await writeFile(path, newer);
    return new Response(null, { status: 204 });
  });
  expect(await run("logout")).toMatchObject({ ok: true, result: { revoked: true } });
  expect(await readFile(path, "utf8")).toBe(newer);
  expect(output.join("")).not.toContain(newer);
});

it("sends a labeled tool call from a file, preserving structured results and errors", async () => {
  await login();
  const input = join(root, "input.json");
  await writeFile(input, JSON.stringify({ id: "draft" }));
  request.mockResolvedValueOnce(
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { structuredContent: { id: "draft", body: token } },
    }),
  );
  const args = ["call", "get_post", input];
  expect(await run(...args)).toMatchObject({
    ok: true,
    result: { id: "draft", body: "[redacted]" },
  });
  const [url, init] = request.mock.calls[0] ?? [];
  expect(url).toBe(origin + "/api/content-mcp");
  expect(init?.redirect).toBe("error");
  expect(new Headers(init?.headers).get("X-Actor-Label")).toBe("content-cli");
  expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + token);
  expect(JSON.parse(String(init?.body))).toMatchObject({
    method: "tools/call",
    params: { name: "get_post", arguments: { id: "draft" } },
  });
  const error = { code: "Conflict", message: "Read again.", currentState: "draft" };
  request.mockResolvedValueOnce(
    Response.json({
      result: { isError: true, content: [{ type: "text", text: JSON.stringify(error) }] },
    }),
  );
  expect(await run(...args)).toMatchObject({ ok: false, error });
  request.mockResolvedValueOnce(new Response(token, { status: 401 }));
  expect(await run(...args)).toMatchObject({ ok: false, error: { code: "LoginRequired" } });
  await writeFile(input, "invalid");
  expect(await run(...args)).toMatchObject({ ok: false, error: { code: "InputFile" } });
  expect(request).toHaveBeenCalledTimes(3);
});

it("gives sign-in advice without a token and keeps credentials scoped to the origin", async () => {
  await login();
  vi.stubEnv("EGGHEAD_BUILDER_URL", "https://another.test");
  expect(await run("call", "list_tags", "tags.json")).toMatchObject({
    error: { code: "LoginRequired" },
  });
  vi.stubEnv("EGGHEAD_BUILDER_URL", "http://builder.test");
  expect(await run("logout")).toMatchObject({ error: { code: "InvalidOrigin" } });
  expect(request).not.toHaveBeenCalled();
});

const accepted = () => Response.json({ success: true, videoResourceId: "video" });
const tools = () =>
  Response.json({ result: { tools: [{ name: "create_post" }, { name: "publish_post" }] } });
const post = (state = "draft") =>
  Response.json({ result: { structuredContent: { id: "draft", fields: { state } } } });
const signed = (address: string) =>
  Response.json({ publicUrl: address, signedUrl: address + "?signature=private" });

it("resumes after a lost upload reply with the same URL and key, without putting the file again", async () => {
  await login();
  const video = join(root, "a clip.mp4");
  const args = ["upload", video, "--post", "draft"];
  await writeFile(video, "first clip");
  const address = "https://storage.test/first.mp4";
  let bytes = "";
  request
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(signed(address))
    .mockImplementationOnce(async (_, init) => {
      bytes = await new Response(init?.body).text();
      return new Response();
    })
    .mockResolvedValueOnce(post())
    .mockRejectedValueOnce(new Error("lost response " + token));
  expect(await run(...args)).toMatchObject({
    ok: false,
    error: { code: "UploadInterrupted" },
    fix: expect.stringMatching(/same file.*post/i),
  });
  const [sign, put, , notify] = request.mock.calls.slice(2);
  expect(String(sign?.[0])).toContain("/api/uploads/signed-url?objectName=a%20clip.mp4");
  expect(put?.[0]).toBe(address + "?signature=private");
  expect(put?.[1]?.method).toBe("PUT");
  expect(new Headers(put?.[1]?.headers).has("Authorization")).toBe(false);
  expect(put?.[1]?.redirect).toBe("error");
  expect(bytes).toBe("first clip");
  expect(new Headers(put?.[1]?.headers).get("Content-Length")).toBe(String(bytes.length));
  expect(notify?.[0]).toBe(origin + "/api/uploads/new");
  const sent = JSON.parse(String(notify?.[1]?.body));
  expect(sent).toMatchObject({
    file: { url: address, name: "a clip.mp4" },
    metadata: { parentResourceId: "draft" },
    idempotencyKey: expect.any(String),
  });
  request
    .mockClear()
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(accepted());
  expect(await run(...args)).toMatchObject({ ok: true, result: { videoResourceId: "video" } });
  expect(request).toHaveBeenCalledTimes(4);
  expect(JSON.parse(String(request.mock.lastCall?.[1]?.body))).toEqual(sent);
  await writeFile(video, "changed clip");
  request
    .mockClear()
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(signed("https://storage.test/new.mp4"))
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(accepted());
  expect((await run(...args)).ok).toBe(true);
  expect(JSON.parse(String(request.mock.lastCall?.[1]?.body)).idempotencyKey).not.toEqual(
    sent.idempotencyKey,
  );
});

const offerUpload = (address: string, state = "draft", after = state) =>
  request
    .mockClear()
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post(state))
    .mockResolvedValueOnce(signed(address))
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(post(after));
const sentUpload = () => JSON.parse(String(request.mock.lastCall?.[1]?.body));

it.each([
  ["interruption", "UploadInterrupted"],
  ["refusal", "StorageRefused"],
  ["change with restored mtime", "InputFile"],
])("uploads again without --new after a PUT %s", async (failure, code) => {
  await login();
  const video = join(root, "again.mp4");
  const args = ["upload", video, "--post", "draft"];
  await writeFile(video, "same bytes");
  await utimes(video, 1, 1);
  let puts = 0;
  const keys: string[] = [];
  request.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/api/content-mcp"))
      return JSON.parse(String(init?.body)).method === "tools/list" ? tools() : post();
    if (String(url).includes("/api/uploads/signed-url"))
      return signed("https://storage.test/" + puts);
    if (init?.method === "PUT") {
      puts++;
      if (puts === 2) {
        if (failure === "interruption") throw new Error("disconnected");
        if (failure === "refusal") return new Response(null, { status: 409 });
        await writeFile(video, "same bytes");
        await utimes(video, 1, 1);
      }
      return new Response();
    }
    keys.push(JSON.parse(String(init?.body)).idempotencyKey);
    return accepted();
  });
  expect((await run(...args)).ok).toBe(true);
  const failed = await run(...args, "--new");
  expect(failed).toMatchObject({ error: { code } });
  expect((await run(...args)).ok).toBe(true);
  expect(puts).toBe(3);
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toEqual(keys[0]);
  expect(failed.fix).toMatch(/without --new/);
});

it.each(["write", "remove"])(
  "reports a local receipt %s failure before notifying the builder",
  async (action) => {
    await login();
    const video = join(root, "clip.mp4");
    await writeFile(video, "clip");
    request
      .mockResolvedValueOnce(tools())
      .mockResolvedValueOnce(post())
      .mockImplementationOnce(async () => {
        // Make the receipt folder unavailable even when running as a privileged user.
        const dir = join(root, "egghead", "builder.test");
        await rename(dir, join(root, "moved"));
        await writeFile(dir, "file");
        return signed("https://storage.test/clip");
      })
      .mockResolvedValueOnce(new Response());
    const flags = action === "remove" ? ["--new"] : [];
    expect(await run("upload", video, "--post", "draft", ...flags)).toMatchObject({
      error: { code: "PrivateFile" },
      fix: expect.stringMatching(/receipt.*disk space.*permissions/i),
    });
    expect(request).toHaveBeenCalledTimes(action === "remove" ? 3 : 4);
    expect(output.join("")).not.toContain(root);
  },
);

it("keeps the previous receipt and recommends --new when signing fails", async () => {
  await login();
  const video = join(root, "clip.mp4");
  const args = ["upload", video, "--post", "draft"];
  await writeFile(video, "same bytes");
  offerUpload("https://storage.test/old").mockResolvedValueOnce(accepted());
  expect((await run(...args)).ok).toBe(true);
  const first = sentUpload();
  request
    .mockClear()
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(new Response("private detail", { status: 503 }));
  expect(await run(...args, "--new")).toMatchObject({
    error: { status: 503 },
    fix: expect.stringMatching(/with --new/),
  });
  expect(output.join("")).not.toContain("private detail");
  request
    .mockClear()
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(accepted());
  expect((await run(...args)).ok).toBe(true);
  expect(sentUpload()).toEqual(first);
});

it("checks the draft again after the PUT and reports the status if notification fails", async () => {
  await login();
  const video = join(root, "clip.mp4");
  const args = ["upload", video, "--post", "draft"];
  await writeFile(video, "clip");
  offerUpload("https://storage.test/review", "draft", "published");
  expect(await run(...args)).toMatchObject({ error: { code: "NotDraft" } });
  expect(request.mock.lastCall?.[0]).toBe(origin + "/api/content-mcp");
  expect(JSON.parse(String(request.mock.lastCall?.[1]?.body)).params.name).toBe("get_post");
  request
    .mockClear()
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(new Response("private detail", { status: 429 }));
  expect(await run(...args)).toMatchObject({ error: { status: 429 } });
  expect(request.mock.lastCall?.[0]).toBe(origin + "/api/uploads/new");
  expect(output.join("")).not.toContain("private detail");
});

it("replaces a receipt before notifying the builder and resumes the replacement after a lost reply", async () => {
  await login();
  const video = join(root, "clip.mp4");
  const args = ["upload", video, "--post", "draft"];
  await writeFile(video, "unchanged clip");
  offerUpload("https://storage.test/old").mockResolvedValueOnce(accepted());
  expect((await run(...args)).ok).toBe(true);
  const first = sentUpload();
  const dir = join(root, "egghead", "builder.test");
  const receipt = join(dir, (await readdir(dir)).find((name) => name.startsWith("upload-")) ?? "");
  const address = "https://storage.test/replacement";
  let atPost = "";
  offerUpload(address).mockImplementationOnce(async () => {
    atPost = await readFile(receipt, "utf8");
    throw new Error("connection closed");
  });
  expect(await run(...args, "--new")).toMatchObject({
    error: { code: "UploadInterrupted" },
    fix: expect.stringMatching(/get_post.*without --new/i),
  });
  const replacement = sentUpload();
  expect(replacement.idempotencyKey).not.toBe(first.idempotencyKey);
  expect(replacement.file.url).toBe(address);
  expect(JSON.parse(atPost)).toEqual({ url: address, idempotencyKey: replacement.idempotencyKey });
  expect((await stat(receipt)).mode & 0o777).toBe(0o600);
  // The temporary name can still exist when another process reads the receipt.
  await link(receipt, receipt + ".temp");
  request
    .mockClear()
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(accepted());
  expect((await run(...args)).ok).toBe(true);
  expect(sentUpload()).toEqual(replacement);
  expect(request).toHaveBeenCalledTimes(4);
  await unlink(receipt);
  await symlink(receipt + ".temp", receipt);
  request.mockClear().mockResolvedValueOnce(tools()).mockResolvedValueOnce(post());
  expect((await run(...args)).ok).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
  offerUpload("https://storage.test/fresh").mockResolvedValueOnce(accepted());
  expect((await run("upload", "--new", video, "--post", "draft")).ok).toBe(true);
  expect(sentUpload().file.url).toBe("https://storage.test/fresh");
  expect(await readFile(receipt + ".temp", "utf8")).toBe(atPost);
  expect(JSON.parse(await readFile(receipt, "utf8")).idempotencyKey).toBe(
    sentUpload().idempotencyKey,
  );
});

it.each(["published", "archived"])(
  "requires a separate choice to replace a video on a %s post",
  async (state) => {
    await login();
    const video = join(root, "clip.mp4");
    await writeFile(video, "replacement");
    const args = ["upload", video, "--post", "draft"];
    request.mockClear().mockResolvedValueOnce(tools()).mockResolvedValueOnce(post(state));
    expect(await run(...args, "--new")).toMatchObject({
      error: { code: "NotDraft" },
      fix: expect.stringContaining("--replace-published"),
    });
    expect(request).toHaveBeenCalledTimes(2);
    offerUpload("https://storage.test/published", state).mockResolvedValueOnce(accepted());
    expect((await run(...args, "--replace-published", "--new")).ok).toBe(true);
    expect(request).toHaveBeenCalledTimes(6);
  },
);

it.each(["missing", "oversized"])("refuses %s input before requesting storage", async (kind) => {
  await login();
  const video = join(root, "clip.mp4");
  const args = ["upload", video, "--post", "draft"];
  if (kind === "oversized") {
    await writeFile(video, "");
    await truncate(video, 5_000_000_001);
  }
  request.mockResolvedValueOnce(tools()).mockResolvedValueOnce(post());
  const result = await run(...args);
  expect(result).toMatchObject({ error: { code: "InputFile" } });
  if (kind === "oversized") expect(result.fix).toContain("5 GB");
  expect(request).toHaveBeenCalledTimes(2);
});

it("reports only the storage status when a PUT is refused", async () => {
  await login();
  const video = join(root, "clip.mp4");
  const args = ["upload", video, "--post", "draft"];
  await writeFile(video, "clip");
  request
    .mockClear()
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(signed("https://storage.test/refused"))
    .mockResolvedValueOnce(new Response("storage detail", { status: 403 }));
  expect(await run(...args)).toMatchObject({ error: { code: "StorageRefused", status: 403 } });
  expect(output.join("")).not.toMatch(/signature|storage.test|storage detail/);
  expect(request).toHaveBeenCalledTimes(4);
});

it("checks publishing before upload and keeps the storage URL out of errors", async () => {
  await login();
  const video = join(root, "clip.mp4");
  const args = ["upload", video, "--post", "draft"];
  await writeFile(video, "clip");
  request.mockResolvedValueOnce(Response.json({ result: { tools: [{ name: "create_draft" }] } }));
  expect(await run(...args)).toMatchObject({ error: { code: "PublishingOff" } });
  expect(request).toHaveBeenCalledOnce();
  request
    .mockClear()
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(signed("https://storage.test/clip.mp4"))
    .mockRejectedValueOnce(new Error("https://storage.test/clip.mp4?signature=private"));
  expect(await run(...args)).toMatchObject({ error: { code: "UploadInterrupted" } });
  expect(output.join("")).not.toMatch(/signature|storage.test/);
  expect(request).toHaveBeenCalledTimes(4);
});

it.each(["create_draft", "create_post"])(
  "explains how to retry %s after a lost reply",
  async (name) => {
    await login();
    const input = join(root, "create.json");
    await writeFile(
      input,
      JSON.stringify({ title: "Draft", idempotencyKey: "lesson", postType: "lesson" }),
    );
    request.mockRejectedValueOnce(new Error("transport detail " + token));
    expect(await run("call", name, input)).toMatchObject({
      error: { code: "RequestFailed" },
      fix: expect.stringMatching(
        name === "create_draft" ? /list_posts.*same.*idempotencyKey/i : /same.*idempotencyKey/i,
      ),
    });
    expect(output.join("")).not.toContain("transport detail");
  },
);

it("checks the list before repeating an unkeyed draft creation", async () => {
  await login();
  const input = join(root, "draft.json");
  await writeFile(input, "{}");
  request.mockRejectedValueOnce(new Error());
  const result = await run("call", "create_draft", input);
  expect(result.fix).toContain("list_posts");
  expect(result.fix).not.toMatch(/key/i);
});

it("does not retry an expired device code or print a failed token response", async () => {
  request
    .mockResolvedValueOnce(
      Response.json({
        device_code: "grant",
        user_code: "test-code",
        expires_in: 600,
        interval: 1,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ error: "expired_token", detail: token }, { status: 403 }),
    );
  const pending = run("login");
  await vi.waitFor(() => expect(prompts).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(1100);
  expect(await pending).toMatchObject({ error: { code: "LoginFailed" } });
  expect(request).toHaveBeenCalledTimes(2);
});
