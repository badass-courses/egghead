import { markdownField, stringField, type JsonFields } from "./fields";

const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  nbsp: " ",
  quot: '"',
  apos: "'",
  "#39": "'",
};

function preview(value: string) {
  const paragraphs = value
    .slice(0, 8192)
    .replace(/(?:~~~|\x60{3})[\s\S]*?(?:~~~|\x60{3}|$)/g, " ")
    .replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, " ")
    .replace(/<\/(?:p|div|li|h[1-6])>|<br\s*\/?>/gi, "\n\n")
    .split(/\n\s*\n/);
  for (const paragraph of paragraphs) {
    const part = paragraph.trim();
    if (/^(?:\[[^\]]*]\([^)]+\)|<a\b[^>]*>[^<]*<\/a>)\s*[.!]?$/i.test(part)) continue;
    const text = part
      .replace(/<[/!a-z][^>]*>/gi, " ")
      .replace(/!\[[^\]]*]\([^)]+\)/g, " ")
      .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
      .replace(/(?:https?:\/\/|www\.)\S+/gi, " ")
      .replace(/^(?:>\s*|#{1,6}\s+|[-+*]\s+)+/gm, "")
      .replace(/[*~\x60]/g, "")
      .replace(/(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])/gu, "$1")
      .replace(/&(\w+|#39);/g, (match: string, key: string) =>
        Object.hasOwn(entities, key) ? (entities[key] ?? match) : match,
      )
      .replace(/\s+/g, " ")
      .trim();
    if (
      !/[\p{L}\p{N}]/u.test(text) ||
      /content manifest rehearsal|legacy public archive route preserved|mux\.com|\.m3u8\b/i.test(
        text,
      )
    )
      continue;
    const chars = Array.from(text);
    return chars.length <= 260
      ? text
      : chars
          .slice(0, 257)
          .join("")
          .replace(/\s+\S*$/, "") + "...";
  }
  return "";
}

/** Only the heading excerpt and the Markdown rendered below it are public copy.
 * A separate description behind a summary and a body isn't shown. */
export function headExcerpt(fields: JsonFields) {
  const heading = stringField(fields, "summary") ?? stringField(fields, "description");
  return preview(heading?.split(/\n{2,}/, 1)[0] ?? "") || preview(markdownField(fields) ?? "");
}
