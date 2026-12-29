import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
const login = async () => {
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
  const pending = run("login");
  await vi.waitFor(() => expect(prompts).toHaveLength(1));
  expect(prompts[0]).toContain(origin + "/activate");
  expect(prompts[0]).toContain("test-code");
  expect(prompts[0]).not.toContain("private-device-code");
  await vi.advanceTimersByTimeAsync(2100);
  expect(await pending).toMatchObject({ ok: true });
  expect(String(request.mock.calls[1]?.[1]?.body)).toContain("device_code=private-device-code");
  request.mockClear();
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
const post = () => Response.json({ result: { structuredContent: { id: "draft" } } });
const signed = (address: string) =>
  Response.json({ publicUrl: address, signedUrl: address + "?signature=private" });

it("resumes after a lost upload reply with the same URL and key, without putting the file again", async () => {
  await login();
  const video = join(root, "a clip.mp4");
  const args = ["upload", video, "--post", "draft"];
  await writeFile(video, "first clip");
  const address = "https://storage.test/first.mp4";
  request
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(signed(address))
    .mockResolvedValueOnce(new Response())
    .mockRejectedValueOnce(new Error("lost response " + token));
  expect(await run(...args)).toMatchObject({
    ok: false,
    error: { code: "UploadInterrupted" },
    fix: expect.stringMatching(/same file.*post/i),
  });
  const [sign, put, notify] = request.mock.calls.slice(2);
  expect(String(sign?.[0])).toContain("/api/uploads/signed-url?objectName=a%20clip.mp4");
  expect(put?.[0]).toBe(address + "?signature=private");
  expect(put?.[1]?.method).toBe("PUT");
  expect(new Headers(put?.[1]?.headers).has("Authorization")).toBe(false);
  expect(put?.[1]?.redirect).toBe("error");
  expect(await new Response(put?.[1]?.body).text()).toBe("first clip");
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
    .mockResolvedValueOnce(accepted());
  expect(await run(...args)).toMatchObject({ ok: true, result: { videoResourceId: "video" } });
  expect(request).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String(request.mock.lastCall?.[1]?.body))).toEqual(sent);
  await writeFile(video, "changed clip");
  request
    .mockClear()
    .mockResolvedValueOnce(tools())
    .mockResolvedValueOnce(post())
    .mockResolvedValueOnce(signed("https://storage.test/new.mp4"))
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(accepted());
  expect((await run(...args)).ok).toBe(true);
  expect(JSON.parse(String(request.mock.lastCall?.[1]?.body)).idempotencyKey).not.toEqual(
    sent.idempotencyKey,
  );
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
      fix: expect.stringMatching(/same.*idempotencyKey/i),
    });
    expect(output.join("")).not.toContain("transport detail");
  },
);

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
