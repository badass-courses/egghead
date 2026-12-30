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

function* paragraphsForHead(value: string) {
  // Keep inline code verbatim. Remove any existing markers before numbering the spans.
  const code: string[] = [];
  const paragraphs = value
    .slice(0, 8192)
    .replaceAll("\uFFFC", " ")
    .replace(/(?:~~~|\x60{3})[\s\S]*?(?:~~~|\x60{3}|$)/g, " ")
    .replace(
      /(\x60{1,2})([^\n]+?)\1/g,
      (_match, _ticks, literal: string) => "\uFFFC" + (code.push(literal) - 1) + "\uFFFC",
    )
    .replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, " ")
    .replace(/<\/(?:p|div|li|h[1-6])>|<br\s*\/?>/gi, "\n\n")
    .replace(/^(#{1,6}[ \t]+[^\n]*)$/gm, "$1\n\n")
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
      .trim()
      .replace(/\uFFFC(\d+)\uFFFC/g, (_match, index: string) => code[Number(index)] ?? "");
    if (
      !/[\p{L}\p{N}]/u.test(text) ||
      /content manifest rehearsal|legacy public archive route preserved|mux\.com|\.m3u8\b|playback[-_]?id/i.test(
        text,
      )
    )
      continue;
    yield { text, heading: /^(?:#{1,6}\s|<h[1-6]\b)/i.test(part) };
  }
}

function shorten(text: string) {
  const chars = Array.from(text);
  if (chars.length <= 260) return text;
  const prefix = chars.slice(0, 259).join("");
  return (/\s/.test(chars[259] ?? "") ? prefix : prefix.replace(/\s+\S*$/, "")).trimEnd() + "…";
}

/** Only the visible heading excerpt and the Markdown rendered below it are public copy. */
export function headExcerpt(fields: JsonFields) {
  const summary = stringField(fields, "summary") ?? stringField(fields, "description");
  const intro = summary?.split(/\r?\n\s*\n/, 1)[0] ?? "";
  let short = "";
  let title = "";
  for (const source of [intro, markdownField(fields) ?? ""]) {
    for (const { text, heading } of paragraphsForHead(source)) {
      if (heading) title ||= text;
      else if (text.length < 25) short ||= text;
      else return shorten(text);
    }
  }
  return short || shorten(title);
}
