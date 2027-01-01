/** What a row says about access, and whose it is. Shared by the access read and the look at a
 * plan that ended a moment ago, so both mean the same people. Each holder takes the user's id
 * three times: once in the join to `membership`, twice in the condition. */
export const ACCESS_COLUMNS_SQL = `
    entitlement.entitlementType,
    entitlement.sourceType,
    CASE WHEN JSON_EXTRACT(membership.fields, '$.hasAccountMemberRole') = TRUE
           AND JSON_EXTRACT(membership.fields, '$.hasAccountOwnerRole') = FALSE
      THEN 1 ELSE 0 END AS memberOnly,
    JSON_UNQUOTE(JSON_EXTRACT(entitlement.metadata, '$.status')) AS status,
    JSON_UNQUOTE(JSON_EXTRACT(entitlement.metadata, '$.sellableId')) AS sellableId,
    JSON_UNQUOTE(JSON_EXTRACT(entitlement.metadata, '$.sellableType')) AS sellableType,
    JSON_UNQUOTE(JSON_EXTRACT(entitlement.metadata, '$.restrictedToCountry')) AS restrictedToCountry`;

export const ACCESS_ROWS_FROM_SQL = `
  FROM egghead_Entitlement entitlement
  LEFT JOIN egghead_OrganizationMembership membership
    ON membership.organizationId = entitlement.organizationId
   AND membership.userId = ?`;

export const ACCESS_HOLDER_SQL = `(
      entitlement.userId = ?
      OR (
        membership.userId = ?
        AND JSON_UNQUOTE(JSON_EXTRACT(membership.fields, '$.hasAccountMemberRole')) = 'true'
      )
    )`;
