import type { ContentAudit } from '@egghead/core/content'

type Fields = Record<string, unknown>

export function recordPostWrite(fields: Fields | null, audit?: ContentAudit) {
	if (!audit) return {}
	const history = fields?.contentMcpAudit
	return {
		contentMcpAudit: [
			...(Array.isArray(history) ? history : []),
			{ ...audit, at: new Date().toISOString() },
		],
	}
}

/** Generic resource readers also return posts nested in a course. */
export function withoutPostAudit<T extends { fields?: Fields | null }>(row: T) {
	if (!row.fields?.contentMcpAudit) return row
	const { contentMcpAudit: _audit, ...fields } = row.fields
	return { ...row, fields }
}
