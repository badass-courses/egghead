import { createHash } from "node:crypto";
import { z } from "zod";

export class VideoImportError extends Error {}

export function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

const record = z.strictObject({
  railsId: z.int().positive(),
  slug: z
    .string()
    .max(255)
    .regex(/^[a-z0-9][a-z0-9_-]*$/)
    .refine((value) => value !== "null"),
  pro: z.boolean(),
  duration: z.int().nonnegative(),
  host: z.enum(["mux", "old"]),
  hls: z.string().max(2048),
});

// Match the raw string. URL normalization would silently accept credentials,
// ports, escapes and dot segments that the export never needs.
const mux = /^https:\/\/stream\.mux\.com\/([A-Za-z0-9]{32,128})\.m3u8$/;
const old =
  /^https:\/\/d2c5owlt6rorc3\.cloudfront\.net\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.m3u8$/;

export function readVideos(raw: string) {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new VideoImportError("Invalid JSON");
  }
  const parsed = z.array(record).min(1).safeParse(json);
  if (!parsed.success) throw new VideoImportError("Invalid video records");
  // JSON.parse discards repeated keys (including escaped spellings). The
  // validated array contains only flat records with exactly six keys.
  const keys = [...raw.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter((token) => token[1]);
  if (keys.length !== parsed.data.length * Object.keys(record.shape).length)
    throw new VideoImportError("Duplicate JSON key");

  const videos = parsed.data.map((row, index) => {
    const playback = row.host === "mux" ? mux.exec(row.hls)?.[1] : undefined;
    if (row.host === "mux" ? !playback : !old.test(row.hls))
      throw new VideoImportError(`Invalid video source at index ${index}`);
    return Object.assign(row, { playback, index, id: `rails-lesson-video-${row.railsId}` });
  });
  for (const key of ["railsId", "slug", "hls"] as const) {
    if (new Set(videos.map((row) => row[key])).size !== videos.length)
      throw new VideoImportError("Duplicate lesson or source");
  }
  for (const { playback, index } of videos) {
    if (
      playback &&
      videos.some(
        (row) => row.slug.includes(playback) || (row.index !== index && row.hls.includes(playback)),
      )
    )
      throw new VideoImportError("Cross-lesson playback reference");
  }
  return videos;
}

export type Video = ReturnType<typeof readVideos>[number];

export function videoRows(
  row: Video,
  parents: string[],
  createdById: string,
  planSha256: string,
  at: Date,
) {
  const railsLessonVideoImport = { version: 1, planSha256, importedAt: at.toISOString() };
  const common = { createdAt: at, updatedAt: at, deletedAt: null, organizationId: null };
  return {
    video: {
      ...common,
      id: row.id,
      type: "videoResource",
      createdById,
      currentVersionId: null,
      createdByOrganizationMembershipId: null,
      slug: null,
      fields: {
        legacyRailsLessonId: row.railsId,
        duration: row.duration,
        state: "ready",
        railsLessonVideoImport,
        ...(row.playback ? { muxPlaybackId: row.playback } : { currentVideoHlsUrl: row.hls }),
      },
    },
    links: parents.map((resourceOfId) => ({
      ...common,
      resourceOfId,
      resourceId: row.id,
      position: 0,
      metadata: { railsLessonVideoImport },
    })),
  };
}
