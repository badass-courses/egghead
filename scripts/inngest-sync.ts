/**
 * Sync an app's Inngest functions after a production deploy.
 *
 * Inngest learns about new or changed functions only when an app is synced:
 * a `PUT` to its serve route. The serve handler (inngest 3.54.2,
 * `InngestCommHandler`, out-of-band sync) then registers with Inngest Cloud,
 * signed with the app's own signing key, and answers `{ message, modified }`.
 * The caller needs no secret.
 *
 * The handler registers the URL the PUT arrived on, so each app is synced at a
 * fixed production origin from the table below, never at a deployment URL
 * taken from an event payload. A deployment URL would re-point the app at one
 * immutable build. `egghead.io` must not appear here while it serves
 * egghead-next: that is a different Inngest app.
 *
 * Run with plain Node 24 (type stripping), no install needed:
 *
 *   node scripts/inngest-sync.ts --project egghead-web
 *   node scripts/inngest-sync.ts --github-event        # reads GITHUB_EVENT_NAME / GITHUB_EVENT_PATH
 *
 * Success is HTTP 200 with `message: "Successfully registered"`. `modified` is
 * logged but means nothing for drift: Inngest answered `modified: true` to two
 * back-to-back syncs of an unchanged egghead-web on 2026-12-16.
 *
 * Output is the status code and the `message` field only. Response bodies can
 * carry configuration, so nothing else is printed.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Vercel project name → production origin. Both serve Inngest at `/api/inngest`. */
export const INNGEST_APPS = {
  // apps/web: `serve(inngestConfig)`, no serveHost/servePath. The project's only domain.
  "egghead-web": "https://egghead-web.vercel.app",
  // apps/builder-egghead: same, and its `/api/cron` already self-syncs at COURSEBUILDER_URL.
  "course-builder-egghead": "https://builder.egghead.io",
} as const;

export type InngestProject = keyof typeof INNGEST_APPS;

export const SERVE_PATH = "/api/inngest";
export const REGISTERED_MESSAGE = "Successfully registered";

export function isInngestProject(value: unknown): value is InngestProject {
  return typeof value === "string" && Object.hasOwn(INNGEST_APPS, value);
}

export function syncUrl(project: InngestProject): string {
  return new URL(SERVE_PATH, INNGEST_APPS[project]).href;
}

export type SyncResult =
  | {
      readonly kind: "registered";
      readonly status: number;
      readonly message: string;
      readonly modified: boolean;
    }
  | {
      readonly kind: "failed";
      readonly status: number | null;
      readonly message: string;
      readonly retryable: boolean;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keep a logged message to one short line. */
function oneLine(value: string): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

function retryableStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

/** Read the SDK's `{ message, modified }` answer. Anything else is a failure. */
export function interpretResponse(status: number, bodyText: string): SyncResult {
  let message = "";
  let modified: unknown;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (isRecord(parsed)) {
      if (typeof parsed["message"] === "string") message = parsed["message"];
      modified = parsed["modified"];
    }
  } catch {
    message = "(response was not JSON)";
  }
  if (status === 200 && message === REGISTERED_MESSAGE && typeof modified === "boolean") {
    return { kind: "registered", status, message, modified };
  }
  return {
    kind: "failed",
    status,
    message: oneLine(message || "(no message field)"),
    retryable: retryableStatus(status),
  };
}

export type SyncDeps = {
  readonly fetch: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
};

export const DEFAULT_BACKOFF_MS = [5_000, 15_000, 45_000] as const;
const REQUEST_TIMEOUT_MS = 90_000;

/** PUT the app's serve route, retrying 5xx, 408, 429 and network failures. */
export async function syncApp(
  project: InngestProject,
  deps: SyncDeps,
  backoffMs: readonly number[] = DEFAULT_BACKOFF_MS,
): Promise<SyncResult> {
  const url = syncUrl(project);
  const attempts = backoffMs.length + 1;
  const put = async (): Promise<SyncResult> => {
    try {
      const response = await deps.fetch(url, {
        method: "PUT",
        headers: { "user-agent": "egghead-inngest-sync (GitHub Actions)" },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return interpretResponse(response.status, await response.text());
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      return {
        kind: "failed",
        status: null,
        message: oneLine(`network: ${name}`),
        retryable: true,
      };
    }
  };
  // Sequential by design: each retry waits on the last answer and its backoff.
  const attempt = async (n: number): Promise<SyncResult> => {
    const result = await put();
    deps.log(
      `${project} attempt ${n}/${attempts}: status=${result.status ?? "none"} message=${JSON.stringify(result.message)}` +
        (result.kind === "registered" ? ` modified=${result.modified}` : ""),
    );
    const wait = backoffMs[n - 1];
    if (result.kind === "registered" || !result.retryable || wait === undefined) return result;
    await deps.sleep(wait);
    return attempt(n + 1);
  };
  return attempt(1);
}

/** A GitHub event, as far as this script reads it. */
export type GithubEvent = { readonly name: string; readonly payload: unknown };

function field(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * The builder's GitHub deployment environment, read back from real Vercel
 * deployments in this repo. The separator is an en dash (U+2013), not a hyphen;
 * the workflow's `if:` gate must use the same string.
 */
export const BUILDER_DEPLOYMENT_ENVIRONMENT = "Production \u2013 course-builder-egghead";

/** What a GitHub event asks for: one app to sync, or nothing and why. */
export type Resolution =
  | { readonly kind: "sync"; readonly project: InngestProject }
  | { readonly kind: "ignored"; readonly reason: string };

/** Show an event value in a reason: quoted, one line, short. */
function shown(value: unknown): string {
  return typeof value === "string" ? oneLine(JSON.stringify(value)) : `(${typeof value})`;
}

const ignored = (reason: string): Resolution => ({ kind: "ignored", reason });

/**
 * Which app, if any, a GitHub event asks us to sync. Preview, beta and unknown
 * projects are ignored, with the reason.
 *
 * - `repository_dispatch` from Vercel (`vercel.deployment.success` or
 *   `.promoted`): `client_payload.environment` must be `production` and
 *   `client_payload.project.name` a project in the table.
 * - `deployment_status` (Vercel's GitHub Deployments; only the builder emits
 *   them in this repo): state `success` on exactly `BUILDER_DEPLOYMENT_ENVIRONMENT`.
 */
export function resolveEvent(event: GithubEvent): Resolution {
  if (event.name === "repository_dispatch") {
    const action = field(event.payload, "action");
    if (action !== "vercel.deployment.success" && action !== "vercel.deployment.promoted") {
      return ignored(`dispatch type ${shown(action)} is not a Vercel success or promote`);
    }
    const environment = field(event.payload, "client_payload", "environment");
    if (environment !== "production") {
      return ignored(`Vercel environment ${shown(environment)} is not production`);
    }
    const project = field(event.payload, "client_payload", "project", "name");
    return isInngestProject(project)
      ? { kind: "sync", project }
      : ignored(`Vercel project ${shown(project)} has no Inngest app here`);
  }
  if (event.name === "deployment_status") {
    const state = field(event.payload, "deployment_status", "state");
    if (state !== "success") return ignored(`deployment state ${shown(state)} is not success`);
    const environment = field(event.payload, "deployment", "environment");
    return environment === BUILDER_DEPLOYMENT_ENVIRONMENT
      ? { kind: "sync", project: "course-builder-egghead" }
      : ignored(
          `deployment environment ${shown(environment)} is not ${JSON.stringify(BUILDER_DEPLOYMENT_ENVIRONMENT)}`,
        );
  }
  return ignored(`event ${shown(event.name)} is not a deploy event`);
}

type Cli = { readonly projects: InngestProject[]; readonly ignoredReason?: string };

function parseCli(argv: readonly string[], env: NodeJS.ProcessEnv): Cli | string {
  const projects: InngestProject[] = [];
  let fromEvent = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--github-event") fromEvent = true;
    else if (arg === "--project") {
      const value = argv[i + 1];
      i += 1;
      if (!isInngestProject(value)) {
        return `unknown --project ${JSON.stringify(value)}; expected one of ${Object.keys(INNGEST_APPS).join(", ")}`;
      }
      projects.push(value);
    } else return `unknown argument ${JSON.stringify(arg)}`;
  }
  if (fromEvent) {
    const name = env["GITHUB_EVENT_NAME"];
    const path = env["GITHUB_EVENT_PATH"];
    if (!name || !path) return "--github-event needs GITHUB_EVENT_NAME and GITHUB_EVENT_PATH";
    const payload: unknown = JSON.parse(readFileSync(path, "utf8"));
    const resolution = resolveEvent({ name, payload });
    if (resolution.kind === "ignored") return { projects, ignoredReason: resolution.reason };
    projects.push(resolution.project);
  } else if (projects.length === 0) {
    return "pass --project <name> or --github-event";
  }
  return { projects };
}

async function main(): Promise<number> {
  const cli = parseCli(process.argv.slice(2), process.env);
  if (typeof cli === "string") {
    console.error(`::error title=inngest sync::${cli}`);
    return 2;
  }
  if (cli.projects.length === 0) {
    // A green run with no PUT must say why, so a mislabelled event is visible.
    console.log(
      `::notice title=Inngest sync skipped::ignored: ${cli.ignoredReason ?? "no app to sync"}`,
    );
    return 0;
  }
  const deps: SyncDeps = {
    fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => console.log(line),
  };
  const results = await Promise.all(
    cli.projects.map(async (project) => ({ project, result: await syncApp(project, deps) })),
  );
  let exitCode = 0;
  for (const { project, result } of results) {
    if (result.kind === "failed") {
      console.error(
        `::error title=Inngest sync failed (${project})::${syncUrl(project)} answered status=${result.status ?? "none"} message=${JSON.stringify(result.message)}. ` +
          "Inngest may not know this deploy's functions. Re-run this job, or sync the app in the Inngest dashboard.",
      );
      exitCode = 1;
    } else {
      console.log(
        `::notice title=Inngest synced (${project})::${result.message}; modified=${result.modified}`,
      );
    }
  }
  return exitCode;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  process.exitCode = await main();
}
