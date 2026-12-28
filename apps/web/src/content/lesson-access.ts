export {
  lessonExplicitlyProFromFields,
  lessonFreeForeverFromFields,
  lessonHasRailsProContentSignal,
  lessonRequiresAccess,
} from "@egghead/core/lesson-access";

/**
 * SQL twin of `lessonFreeForeverFromFields` for queries that filter on the
 * free marking directly. Keep the two in lockstep.
 */
export function lessonFreeForeverSql(alias: string) {
  return `
    COALESCE(
      CASE
        WHEN JSON_TYPE(JSON_EXTRACT(${alias}.fields, '$.isProContent')) = 'BOOLEAN'
          THEN JSON_EXTRACT(${alias}.fields, '$.isProContent') = CAST('false' AS JSON)
        WHEN JSON_TYPE(JSON_EXTRACT(${alias}.fields, '$.is_pro_content')) = 'BOOLEAN'
          THEN JSON_EXTRACT(${alias}.fields, '$.is_pro_content') = CAST('false' AS JSON)
        WHEN JSON_TYPE(JSON_EXTRACT(${alias}.fields, '$.freeAccess')) = 'BOOLEAN'
          THEN JSON_EXTRACT(${alias}.fields, '$.freeAccess') = CAST('true' AS JSON)
        WHEN JSON_TYPE(JSON_EXTRACT(${alias}.fields, '$.free_forever')) = 'BOOLEAN'
          THEN JSON_EXTRACT(${alias}.fields, '$.free_forever') = CAST('true' AS JSON)
        WHEN LOWER(TRIM(JSON_UNQUOTE(JSON_EXTRACT(${alias}.fields, '$.access')))) IN ('free', 'pro')
          THEN LOWER(TRIM(JSON_UNQUOTE(JSON_EXTRACT(${alias}.fields, '$.access')))) = 'free'
        ELSE JSON_EXTRACT(${alias}.fields, '$.freeForever') = CAST('true' AS JSON)
      END,
      FALSE
    )
  `;
}

/** SQL twin of `lessonExplicitlyProFromFields`. */
export function lessonExplicitlyProSql(alias: string) {
  return `COALESCE((
    (JSON_TYPE(JSON_EXTRACT(${alias}.fields, '$.isProContent')) = 'BOOLEAN'
      AND JSON_EXTRACT(${alias}.fields, '$.isProContent') = CAST('true' AS JSON))
    OR (JSON_TYPE(JSON_EXTRACT(${alias}.fields, '$.is_pro_content')) = 'BOOLEAN'
      AND JSON_EXTRACT(${alias}.fields, '$.is_pro_content') = CAST('true' AS JSON))
    OR LOWER(TRIM(JSON_UNQUOTE(JSON_EXTRACT(${alias}.fields, '$.access')))) = 'pro'
    OR (JSON_TYPE(JSON_EXTRACT(${alias}.fields, '$.freeAccess')) = 'BOOLEAN'
      AND JSON_EXTRACT(${alias}.fields, '$.freeAccess') = CAST('false' AS JSON))
  ), FALSE)`;
}

/** SQL twin of `lessonRequiresAccess`; courseLinkedSql is the caller's link predicate. */
export function lessonRequiresAccessSql(alias: string, courseLinkedSql: string) {
  return `((${courseLinkedSql} OR ${lessonExplicitlyProSql(alias)})
    AND NOT ${lessonFreeForeverSql(alias)})`;
}
