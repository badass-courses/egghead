// Server-only. Where each app registers its background jobs with Inngest, and how
// our own callers say who they are: the builder's `/api/cron`, and
// `scripts/inngest-sync.ts` by hand. The script runs without an install, so it
// repeats these values; its test compares the two.

/** Each app's one address for jobs. The website's is its own project address, not egghead.io. */
const ORIGINS = {
  web: "https://egghead-web.vercel.app",
  builder: "https://builder.egghead.io",
} as const;

export type JobApp = keyof typeof ORIGINS;

export function jobAddress(app: JobApp): string {
  return `${ORIGINS[app]}/api/inngest`;
}

/** Sent by our own callers with each registration, and only to the two addresses above. */
export const JOB_SYNC_HEADER = "x-egghead-job-sync";

/** The setting that holds its value: 32 random bytes as hex, used for nothing else. */
export const JOB_SYNC_SETTING = "EGGHEAD_JOB_SYNC_SECRET";

type Environment = Record<string, string | undefined>;

/** Undefined when missing or malformed. Say so in the log, never the value. */
export function jobSyncKey(env: Environment = process.env): string | undefined {
  const value = env[JOB_SYNC_SETTING]?.trim();
  return value && /^[0-9a-f]{64}$/i.test(value) ? value : undefined;
}

export function isLiveDeployment(env: Environment = process.env): boolean {
  return env["VERCEL_ENV"] === "production";
}

/** Whether a URL names either app's live host, whatever its path. */
export function isLiveJobHost(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { hostname } = new URL(url);
  return Object.values(ORIGINS).some((origin) => new URL(origin).hostname === hostname);
}
