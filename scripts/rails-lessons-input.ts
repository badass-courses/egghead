import { createHash } from "node:crypto";
import { z } from "zod";

import { webAddress } from "../apps/web/src/content/code-links";

export class ImportError extends Error {}

const positiveId = z.int().positive();
const text = z.string().trim().min(1);
const link = text.refine((value) => webAddress(value) !== null).nullish();
const muxId = z.string().regex(/^[a-zA-Z0-9]{32,128}$/);
const lesson = z.strictObject({
  railsId: positiveId,
  title: text,
  slug: z
    .string()
    .max(255)
    .regex(/^[a-z0-9][a-z0-9_-]*$/)
    .refine((slug) => slug !== "null"),
  state: z.enum(["retired", "published"]),
  duration: z.int().nonnegative(),
  summary: text.optional(),
  body: text.optional(),
  instructor: z.strictObject({ railsId: positiveId }),
  access: z.enum(["free", "pro"]),
  isPro: z.boolean(),
  freeForever: z.boolean().optional(),
  video: z
    .strictObject({
      muxPlaybackId: muxId.nullish(),
      muxAssetId: muxId.nullish(),
    })
    .nullish(),
  transcript: text.optional(),
  // Where its code can be seen. Older exports have neither.
  codeUrl: link,
  repoUrl: link,
});

export type Lesson = z.infer<typeof lesson> & { video: { muxPlaybackId: string } };
export type InputLine = { line: number; lesson: Lesson | null };

export function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// JSON.parse keeps only the last value for repeated keys. Count the original
// object keys as well so duplicate access signals cannot hide behind a free one.
function keyCount(raw: string) {
  let count = 0;
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)) {
    if (token[1]) count++;
  }
  return count;
}

// Match ids inside longer strings too. Index prefixes so checking all the
// transcripts doesn't require a full pass through the text for each video.
export function checkPublicText(
  rows: ReadonlyArray<{ line: number; lesson: z.infer<typeof lesson> | null }>,
  playbackIds: ReadonlySet<string>,
) {
  const prefixes = new Map<string, string[]>();
  for (const id of playbackIds) {
    const prefix = id.slice(0, 32);
    const group = prefixes.get(prefix) ?? [];
    group.push(id);
    prefixes.set(prefix, group);
  }
  function containsPlayback(value: string) {
    if (/mux\.com/i.test(value)) return true;
    for (const [token] of value.matchAll(/[A-Za-z0-9]{32,}/g)) {
      for (let i = 0; i <= token.length - 32; i++) {
        const group = prefixes.get(token.slice(i, i + 32));
        if (group?.some((id) => token.startsWith(id, i))) return true;
      }
    }
    return false;
  }
  for (const { line, lesson: row } of rows) {
    if (!row) continue;
    const { body, codeUrl, repoUrl, slug, summary, title, transcript } = row;
    for (const field of [title, slug, summary, body, transcript, codeUrl, repoUrl]) {
      if (field && containsPlayback(field)) {
        throw new ImportError(`Video reference in public text on line ${line}`);
      }
    }
  }
}

export function readLessons(source: string): InputLine[] {
  const ids = new Set<number>();
  const slugs = new Set<string>();
  const videos = new Set<string>();
  const lines = source.replace(/\r?\n$/, "").split(/\r?\n/);
  const rows = lines.map((raw, index) => {
    const line = index + 1;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new ImportError(`Invalid JSON on line ${line}`);
    }
    const parsed = lesson.safeParse(json);
    if (!parsed.success) {
      const fields = parsed.error.issues.map((issue) => issue.path.join(".") || "record");
      throw new ImportError(`Invalid line ${line}: ${fields.join(", ")}`);
    }
    const row = parsed.data;
    if (keyCount(raw) !== keyCount(JSON.stringify(row))) {
      throw new ImportError(`Duplicate key on line ${line}`);
    }
    const free = row.access === "free";
    if (row.isPro === free || (row.freeForever ?? free) !== free) {
      throw new ImportError(`Conflicting access on line ${line}`);
    }
    if (ids.has(row.railsId) || slugs.has(row.slug)) {
      throw new ImportError(`Duplicate lesson on line ${line}`);
    }
    ids.add(row.railsId);
    slugs.add(row.slug);
    const playback = row.video?.muxPlaybackId;
    if (playback) {
      if (videos.has(playback)) throw new ImportError(`Duplicate playback on line ${line}`);
      videos.add(playback);
    }
    return { line, lesson: row };
  });
  checkPublicText(rows, videos);
  return rows.map(({ line, lesson: row }) => {
    const muxPlaybackId = row.video?.muxPlaybackId;
    return {
      line,
      lesson: muxPlaybackId ? { ...row, video: { ...row.video, muxPlaybackId } } : null,
    };
  });
}

export function resourceIds(row: Lesson) {
  return { id: `rails-lesson-${row.railsId}`, videoId: `rails-lesson-video-${row.railsId}` };
}

export function lessonRows(row: Lesson, createdById: string, planSha256: string, importedAt: Date) {
  const { id, videoId } = resourceIds(row);
  const metadata = {
    legacyRailsId: row.railsId,
    railsLessonImport: { version: 1, planSha256, importedAt: importedAt.toISOString() },
  };
  const dates = {
    createdAt: importedAt,
    updatedAt: importedAt,
    deletedAt: null,
    organizationId: null,
  };
  const common = {
    ...dates,
    createdById,
    currentVersionId: null,
    createdByOrganizationMembershipId: null,
  };
  return {
    lesson: {
      ...common,
      id,
      type: "lesson",
      slug: row.slug,
      fields: {
        ...metadata,
        legacyRailsLessonId: row.railsId,
        legacyRailsInstructorId: row.instructor.railsId,
        slug: row.slug,
        title: row.title,
        state: row.state,
        visibility: row.isPro ? "pro" : "public",
        description: row.summary ?? "",
        body: row.body ?? null,
        duration: row.duration,
        access: row.access,
        isProContent: row.isPro,
        freeAccess: row.access === "free",
        freeForever: row.access === "free",
        videoResourceId: videoId,
        ...(row.codeUrl && { codeUrl: row.codeUrl }),
        ...(row.repoUrl && { github: row.repoUrl }),
      },
    },
    video: {
      ...common,
      id: videoId,
      type: "videoResource",
      slug: null,
      fields: {
        legacyRailsLessonId: row.railsId,
        railsLessonImport: metadata.railsLessonImport,
        state: "ready",
        duration: row.duration,
        muxPlaybackId: row.video.muxPlaybackId,
        muxAssetId: row.video.muxAssetId ?? null,
        ...(row.transcript ? { transcript: row.transcript } : {}),
      },
    },
    link: { ...dates, resourceOfId: id, resourceId: videoId, position: 0, metadata },
  };
}
