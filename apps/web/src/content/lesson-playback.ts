import "server-only";

import type { RowDataPacket } from "mysql2";
import { cacheLife, cacheTag } from "next/cache";

import { createLocalMysqlConnection } from "../db/local-docker";
import { fieldsFromJson, type JsonFields } from "./fields";
import { lessonResourceCondition, lessonVideoSources } from "./lesson";
import { routeableLessonResourceSql } from "./publication";

// Server-only: this module names unsigned Mux streams. It must never reach a
// client bundle or become a browser-callable action. lesson.ts stays free of
// the marker because plain tsx scripts (phase0-imports) load it.

/**
 * Video sources for one lesson. Unsigned Mux playback means anyone holding
 * the playback id can stream it, so this is read only after the viewer's
 * access is granted and must never ride on `LessonForPage`.
 */
export type LessonPlayback = {
  muxPlaybackId: string | null;
  hlsUrl: string | null;
  dashUrl: string | null;
  posterUrl: string | null;
};

type LessonPlaybackRow = RowDataPacket & {
  fields: unknown;
  videoFields: unknown;
};

function muxThumbnailUrl(playbackId: string | null) {
  return playbackId ? `https://image.mux.com/${playbackId}/thumbnail.webp?time=0` : null;
}

/** Builds the gated playback record. Pure; exported for tests. */
export function lessonPlaybackFromFields(
  fields: JsonFields,
  videoFields: JsonFields,
): LessonPlayback {
  const sources = lessonVideoSources(fields, videoFields);

  return {
    muxPlaybackId: sources.muxPlaybackId,
    hlsUrl: sources.hlsUrl,
    dashUrl: sources.dashUrl,
    posterUrl:
      muxThumbnailUrl(sources.muxPlaybackId) ??
      sources.posterCandidates.find((value) => value !== null) ??
      null,
  };
}

/**
 * Video sources for a lesson. Call only after `resolveLessonAccess` grants
 * the viewer; the result names an unsigned Mux stream. Keyed by lesson id
 * alone because it holds no viewer data; the caller decides who sees it.
 */
export async function getLessonPlayback(id: string): Promise<LessonPlayback | null> {
  "use cache";
  cacheLife("hours");
  cacheTag("egghead-content");
  cacheTag(`egghead-lesson-id:${id}`);

  const connection = await createLocalMysqlConnection();

  try {
    const [rows] = await connection.execute<LessonPlaybackRow[]>(
      `
        SELECT
          lesson.fields,
          (SELECT video.fields
            FROM egghead_ContentResourceResource link
            JOIN egghead_ContentResource video
              ON video.id = link.resourceId
             AND video.deletedAt IS NULL
            WHERE link.resourceOfId = lesson.id
              AND video.type = 'videoResource'
            ORDER BY link.position ASC
            LIMIT 1
          ) AS videoFields
        FROM egghead_ContentResource lesson
        WHERE lesson.deletedAt IS NULL
          ${routeableLessonResourceSql("lesson")}
          AND ${lessonResourceCondition("lesson")}
          AND lesson.id = ?
        LIMIT 1
      `,
      [id],
    );
    const row = rows[0];
    if (!row) return null;

    return lessonPlaybackFromFields(fieldsFromJson(row.fields), fieldsFromJson(row.videoFields));
  } finally {
    await connection.end();
  }
}
