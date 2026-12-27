import { z } from 'zod'

// A stored number becomes its text. As a blank, Save would write over it.
const text = z.union([z.string(), z.number().transform(String)]).catch('')

/** What the account form shows. Its page passes this, never the stored row. */
const AccountFormUser = z.object({
	id: z.string(),
	name: text,
	email: text,
	fields: z
		.object({ affiliateCode: text, slackChannelId: text, slackId: text })
		.catch({ affiliateCode: '', slackChannelId: '', slackId: '' }),
})
export type AccountFormUser = z.infer<typeof AccountFormUser>
export const accountFormUser = (row: unknown) => AccountFormUser.parse(row)

/** What the profile form shows. */
export type ProfileFormUser = {
	id: string
	name: string
	instructor: z.infer<typeof InstructorFields>
}
const InstructorFields = z
	.object({ blueSky: text, twitter: text, website: text, bio: text })
	.catch({ blueSky: '', twitter: '', website: '', bio: '' })
export function profileFormUser(row: {
	id: string
	name: string | null
	profiles: readonly { type: string; fields?: unknown }[]
}): ProfileFormUser {
	const profile = row.profiles.find(({ type }) => type === 'instructor')
	return {
		id: row.id,
		name: row.name ?? '',
		instructor: InstructorFields.parse(profile?.fields),
	}
}
