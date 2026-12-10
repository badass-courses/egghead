import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { hasCustomerIoProducer, hasDynamicOutboundTransport } from "./customer-io-producer-fence";

const root = new URL("../", import.meta.url);
function runtimeFiles(directory: string): string[] {
  return readdirSync(new URL(directory, root), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return [
        "node_modules",
        "dist",
        ".next",
        ".turbo",
        "coverage",
        ".agent_sources",
        ".agent-sources",
      ].includes(entry.name)
        ? []
        : runtimeFiles(path);
    }
    return /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec)\./.test(path) ? [path] : [];
  });
}
const sources = () =>
  ["apps/web/src", "apps/builder-egghead/src", "packages", "scripts"].flatMap(runtimeFiles);
const readSource = (path: string) => readFileSync(new URL(path, root), "utf8");

void test("Customer.io producers are detected before an unguarded SDK, event or HTTP path can ship", () => {
  for (const source of [
    'import Client from "customerio-node"',
    'const client = require("customerio-node")',
    'await import("@customerio/cdp")',
    'const event = "customer.io/identify"',
    'fetch("https://track-eu.customer.io/api/v1/customers")',
    'fetch("https://api.eu.customer.io/v1")',
    'fetch("https://track.customer.io./v1")',
    'fetch("https://api%2ecustomer.io/v1")',
    'const domain = "customer" + ".io"; fetch("https://track." + domain)',
    'const domain = "customer"; const host = `https://api.eu.${domain}.io/v1`; fetch(host)',
    'new URL(["https://api.", "customer", ".io/v1"].join(""))',
    'const pieces = ["customer", "io"]; fetch("https://track." + pieces.join("."))',
    'import Client from "\\x63ustomerio-node"',
  ]) {
    assert.equal(hasCustomerIoProducer(source), true, source);
  }
  assert.equal(hasCustomerIoProducer('const neutral = "synthetic"'), false);
});

void test("Customer.io producers may only be added behind the named erasure-checked seam", () => {
  const offenders = sources()
    .filter((path) => path !== "apps/web/src/coursebuilder/customer-io.ts")
    .filter((path) => hasCustomerIoProducer(readSource(path)));
  assert.deepEqual(
    offenders,
    [],
    "Direct Customer.io SDK, event or destination bypasses erasure policy; use the named guarded seam.",
  );
});

void test("newsletter stays unregistered and the web SDK has no generic email provider", () => {
  assert.doesNotMatch(
    readSource("apps/builder-egghead/src/inngest/inngest.config.ts"),
    /(?:user-created|\buserCreated\b)/,
  );
  assert.doesNotMatch(
    readSource("apps/builder-egghead/src/inngest/inngest.server.ts"),
    /\bemailProvider\s*:/,
  );
  assert.doesNotMatch(readSource("apps/web/src/coursebuilder/config.ts"), /\bemailProvider\b/);
});

void test("every dynamic outbound transport has a current reviewed file and reason", () => {
  const inventory = new URL("scripts/contracts/dynamic-outbound-transports.json", root);
  const reasons = z
    .record(z.string(), z.string().trim().min(1))
    .parse(existsSync(inventory) ? JSON.parse(readFileSync(inventory, "utf8")) : {});
  const dynamicFiles = sources().filter((path) => hasDynamicOutboundTransport(readSource(path)));
  assert.deepEqual(
    dynamicFiles.filter((path) => !reasons[path]),
    [],
    "Review new dynamic destinations before adding a file and a reason. Changes inside listed files still rely on code review; this is not a whole-file hash fence.",
  );
  for (const path of Object.keys(reasons)) {
    assert.ok(
      existsSync(new URL(path, root)),
      `Reviewed transport was deleted or renamed: ${path}`,
    );
    assert.ok(dynamicFiles.includes(path), `Reviewed transport reason no longer applies: ${path}`);
  }
});

void test("dynamic outbound transports require a reviewed file inventory, not a hash re-pin", () => {
  for (const source of [
    "const net = await import(process.env.NETWORK_MODULE); net.request(runtimeUrl)",
    'const net = await import("node:https"); net.request(runtimeUrl)',
    'import("node:https").then(({ request }) => request(runtimeUrl))',
    'const { request: send } = await import("node:https"); send(runtimeUrl)',
    'export { request } from "node:https"',
    "const { fetch: send } = globalThis; send(runtimeUrl)",
    "const browser = globalThis; const { fetch: send } = browser; send(runtimeUrl)",
    "fetch(process.env.MARKETING_URL)",
    'const endpoint = "https://owned.example.test"; function send(endpoint: string) { fetch(endpoint) }',
    'const endpoint = "https://owned.example.test"; function send() { let endpoint = runtimeUrl; fetch(endpoint) }',
    'const sender = globalThis["fe" + "tch"]; sender(runtimeUrl)',
    'import { request } from "node:https"; request(runtimeUrl)',
    'import * as http from "http"; http.get(runtimeUrl)',
    'const http = require("undici"); http.request(runtimeUrl)',
    'import axios from "axios"; axios.post(runtimeUrl, payload)',
    "const send = fetch; send(runtimeUrl)",
    "new WebSocket(runtimeUrl)",
    'const url = new URL("/customers", process.env.REMOTE); fetch(url)',
  ]) {
    assert.equal(hasDynamicOutboundTransport(source), true, source);
  }
  for (const source of [
    'fetch("https://owned.example.test/health")',
    'const host = "https://owned.example.test"; fetch(`${host}/health`)',
    'import axios from "axios"; axios.get("https://owned.example.test/health")',
    "db.get(userId)",
    'import { createServer } from "node:http"; createServer(handler)',
    'const text = "fetch(runtimeUrl)"',
  ]) {
    assert.equal(hasDynamicOutboundTransport(source), false, source);
  }
});
