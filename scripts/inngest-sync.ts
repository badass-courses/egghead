/**
 * Sync an app's Inngest functions by hand, for example right after a production
 * deploy. The builder's `/api/cron` does the same for both apps every 5 minutes.
 *
 * Inngest learns about new or changed functions only when an app is synced:
 * a `PUT` to its serve route. The serve handler (inngest 3.54.2,
 * `InngestCommHandler`, out-of-band sync) then registers with Inngest Cloud,
 * signed with the app's own signing key, and answers `{ message, modified }`.
 *
 * Each app is synced at its fixed production origin from the table below and
 * registers that same address. The website's is its own project address, not
 * egghead.io. Both are also in `packages/core/src/job-registration.ts`; the test
 * compares them.
 *
 * `EGGHEAD_JOB_SYNC_SECRET` (64 hex characters) goes along in a header, so that our
 * own syncs can be told apart. Without it the sync still runs, with a warning.
 *
 * Run with plain Node 24 (type stripping), no install needed. The setting has to be
 * in the environment already; don't type its value in front of the command:
 *
 *   node scripts/inngest-sync.ts --project egghead-web --project course-builder-egghead
 *
 * Success is HTTP 200 with `message: "Successfully registered"`. `modified` is
 * logged but means nothing for drift: Inngest answered `modified: true` to two
 * back-to-back syncs of an unchanged egghead-web on 2026-12-16.
 *
 * Output is the status code and the `message` field only. Response bodies can
 * carry configuration, so nothing else is printed. A message that quotes our
 * header or its value isn't printed either.
 */
import { pathToFileURL } from "node:url";

/** Vercel project name → production origin. Both serve Inngest at `/api/inngest`. */
export const INNGEST_APPS = {
  // apps/web.
  "egghead-web": "https://egghead-web.vercel.app",
  // apps/builder-egghead.
  "course-builder-egghead": "https://builder.egghead.io",
} as const;

export type InngestProject = keyof typeof INNGEST_APPS;

export const SERVE_PATH = "/api/inngest";
export const REGISTERED_MESSAGE = "Successfully registered";

export const SYNC_HEADER = "x-egghead-job-sync";
export const SYNC_SETTING = "EGGHEAD_JOB_SYNC_SECRET";

/** Undefined when missing or malformed. Never print the value. */
export function syncKey(env: Record<string, string | undefined>): string | undefined {
  const value = env[SYNC_SETTING]?.trim();
  return value && /^[0-9a-f]{64}$/i.test(value) ? value : undefined;
}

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

/** Whether a text gives away our header, its value or a part of the value. */
function quotesOurHeader(text: string, key: string | undefined): boolean {
  const lower = text.toLowerCase();
  if (lower.includes(SYNC_HEADER)) return true;
  return key !== undefined && lower.includes(key.toLowerCase().slice(0, 8));
}

/** Read the SDK's `{ message, modified }` answer. Anything else is a failure. */
export function interpretResponse(status: number, bodyText: string, key?: string): SyncResult {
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
  if (quotesOurHeader(message, key)) message = "(message withheld: it quotes our request)";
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
  readonly key?: string | undefined;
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
        headers: {
          "user-agent": "egghead-inngest-sync",
          ...(deps.key ? { [SYNC_HEADER]: deps.key } : {}),
        },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return interpretResponse(response.status, await response.text(), deps.key);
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

function parseCli(argv: readonly string[]): InngestProject[] | string {
  const projects: InngestProject[] = [];
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (argv[i] !== "--project") return `unknown argument ${JSON.stringify(argv[i])}`;
    if (!isInngestProject(value)) {
      return `unknown --project ${JSON.stringify(value)}; expected one of ${Object.keys(INNGEST_APPS).join(", ")}`;
    }
    projects.push(value);
  }
  return projects.length > 0 ? projects : "pass --project <name>, once for each app";
}

async function main(): Promise<number> {
  const projects = parseCli(process.argv.slice(2));
  if (typeof projects === "string") {
    console.error(projects);
    return 2;
  }
  const key = syncKey(process.env);
  if (!key) {
    console.error(`${SYNC_SETTING} is missing or not 64 hex characters. Syncing without it.`);
  }
  const deps: SyncDeps = {
    fetch,
    key,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => console.log(line),
  };
  const results = await Promise.all(projects.map((project) => syncApp(project, deps)));
  const failed = projects.filter((_project, index) => results[index]?.kind !== "registered");
  if (failed.length === 0) return 0;
  console.error(`Not registered: ${failed.join(", ")}. Inngest may not know its current jobs.`);
  return 1;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  process.exitCode = await main();
}
