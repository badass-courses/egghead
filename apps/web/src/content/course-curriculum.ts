import { lessonPublicationRank } from "./canonical-order";
import { fieldsFromJson, stringField } from "./fields";

type CurriculumRow = {
  id: string;
  position: number;
  fields: unknown;
};

/** Keep one identity per course slug, without changing standalone retired routes. */
export function collapseCourseCurriculumRows<T extends CurriculumRow>(rows: readonly T[]): T[] {
  const groups = new Map<string, { row: T; position: number }>();

  for (const row of rows) {
    const fields = fieldsFromJson(row.fields);
    const slug = stringField(fields, "slug");
    if (!slug) continue;

    const existing = groups.get(slug);
    if (!existing) {
      groups.set(slug, { row, position: row.position });
      continue;
    }

    const rank = lessonPublicationRank(fields["state"]);
    const previousRank = lessonPublicationRank(fieldsFromJson(existing.row.fields)["state"]);
    const wins =
      rank < previousRank ||
      (rank === previousRank &&
        (row.position < existing.row.position ||
          (row.position === existing.row.position && row.id.localeCompare(existing.row.id) < 0)));
    groups.set(slug, {
      row: wins ? row : existing.row,
      position: Math.min(existing.position, row.position),
    });
  }

  const kept: T[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const slug = stringField(fieldsFromJson(row.fields), "slug");
    if (!slug) {
      kept.push(row);
      continue;
    }
    if (seen.has(slug)) continue;
    seen.add(slug);
    const group = groups.get(slug);
    if (group) {
      kept.push(
        group.row.position === group.position
          ? group.row
          : Object.assign({}, group.row, { position: group.position }),
      );
    }
  }
  return kept;
}
