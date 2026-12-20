import { unstable_cache } from 'next/cache'
import { UserSchema } from '@/ability'
import { db } from '@/db'
import { accounts, profiles, roles, userRoles, users } from '@/db/schema'
import { getServerAuthSession } from '@/server/auth'
import { TRPCError } from '@trpc/server'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { isEmpty } from '@coursebuilder/nodash'

export function localProfilesEnabled() {
	return process.env.EGGHEAD_BUILDER_LOCAL_PROFILES === 'true'
}

const cachedInstructors = unstable_cache(
	async () => loadEggheadInstructors(false),
	['users'],
	{ revalidate: 3600, tags: ['users'] },
)

export const CompactInstructorSchema = z.object({
	id: z.string(),
	name: z.string().nullable(),
	email: z.string(),
	image: z.string().nullable(),
})
export type CompactInstructor = z.infer<typeof CompactInstructorSchema>

export const EggheadLegacyUserRowSchema = z.object({
	id: z.string(),
	name: z.string().nullable(),
	role: z.string(),
	email: z.string(),
	fields: z
		.record(z.string(), z.unknown())
		.nullish()
		.transform((value) => value ?? {}),
	legacyRailsUserId: z.string().nullable(),
	legacyContactId: z.string().nullable(),
	emailVerified: z.date().nullable(),
	image: z.string().nullable(),
	createdAt: z.date().nullable(),
})
export type EggheadLegacyUserRow = z.infer<typeof EggheadLegacyUserRowSchema>

const eggheadLegacyUserRowSelection = {
	id: users.id,
	name: users.name,
	role: users.role,
	email: users.email,
	fields: users.fields,
	legacyRailsUserId: users.legacyRailsUserId,
	legacyContactId: users.legacyContactId,
	emailVerified: users.emailVerified,
	image: users.image,
	createdAt: users.createdAt,
} as const

export async function findUserByLegacyRailsUserId(
	legacyRailsUserId: string,
): Promise<EggheadLegacyUserRow | null> {
	const user = await db
		.select(eggheadLegacyUserRowSelection)
		.from(users)
		.where(eq(users.legacyRailsUserId, legacyRailsUserId))
		.limit(1)
		.then((rows) => rows[0] ?? null)

	return EggheadLegacyUserRowSchema.nullable().parse(user)
}

export async function findUserByLegacyContactId(
	legacyContactId: string,
): Promise<EggheadLegacyUserRow | null> {
	const user = await db
		.select(eggheadLegacyUserRowSelection)
		.from(users)
		.where(eq(users.legacyContactId, legacyContactId))
		.limit(1)
		.then((rows) => rows[0] ?? null)

	return EggheadLegacyUserRowSchema.nullable().parse(user)
}

export async function getCachedEggheadInstructors() {
	// Don't serve a revoked contributor from the legacy hour-long cache.
	return localProfilesEnabled() ? loadEggheadInstructors(true) : cachedInstructors()
}

async function loadEggheadInstructors(activeOnly: boolean) {
	return db
		.select({
			id: users.id,
			name: users.name,
			email: users.email,
			image: users.image,
		})
		.from(users)
		.innerJoin(userRoles, eq(users.id, userRoles.userId))
		.innerJoin(roles, eq(userRoles.roleId, roles.id))
		.where(
			and(
				eq(roles.name, 'contributor'),
				activeOnly
					? and(
							eq(userRoles.active, true),
							isNull(userRoles.deletedAt),
							eq(roles.active, true),
							isNull(roles.deletedAt),
						)
					: undefined,
			),
		)
}

async function eggheadAccountId(userId: string) {
	const account = await db.query.accounts.findFirst({
		columns: { providerAccountId: true },
		where: and(eq(accounts.userId, userId), eq(accounts.provider, 'egghead')),
	})
	return account?.providerAccountId
}

const legacyByline = unstable_cache(
	async (userId: string) => {
		const accountId = await eggheadAccountId(userId)
		if (!accountId) return null
		const { eggheadPgQuery } = await import('@/db/eggheadPostgres')
		const result = await eggheadPgQuery(
			'SELECT first_name, last_name FROM instructors WHERE user_id = $1',
			[accountId],
		)
		const row = z
			.object({
				first_name: z.string().nullish(),
				last_name: z.string().nullish(),
			})
			.optional()
			.parse(result.rows[0])
		return [row?.first_name, row?.last_name].join(' ').trim() || null
	},
	['rails-byline'],
	{ revalidate: 3600, tags: ['users'] },
)

export async function getInstructorByline(userId: string): Promise<string | null> {
	if (!localProfilesEnabled()) return legacyByline(userId)

	const author = await db.query.users.findFirst({
		columns: { name: true },
		where: eq(users.id, userId),
		with: {
			profiles: {
				columns: { fields: true },
				where: eq(profiles.type, 'instructor'),
			},
		},
	})
	const fields = author?.profiles[0]?.fields
	for (const name of [author?.name, fields?.displayName, fields?.name]) {
		if (typeof name === 'string' && name.trim()) return name.trim()
	}
	return null
}

export const loadUsersForRole = async (role: string) => {
	const usersByRole = await db
		.select({
			id: users.id,
			name: users.name,
			image: users.image,
			role: roles.name,
		})
		.from(users)
		.rightJoin(userRoles, eq(users.id, userRoles.userId))
		.leftJoin(roles, eq(userRoles.roleId, roles.id))
		.where(eq(roles.name, role))

	return z.array(UserSchema).parse(usersByRole)
}

export async function githubAccountsForCurrentUser() {
	const token = await getServerAuthSession()
	if (!token.session?.user) return false

	const userAccounts = await db.query.accounts.findMany({
		where: and(
			eq(accounts.userId, token.session.user.id),
			eq(accounts.provider, 'github'),
		),
	})

	return !isEmpty(userAccounts)
}

export async function addRoleToUser(userId: string, roleName: string) {
	const contributorRole = await db.query.roles.findFirst({
		where: (roles, { eq }) => eq(roles.name, roleName),
	})
	// A missing role row is a broken database, not a user who needs no role:
	// say so instead of leaving the user without the access they were given.
	if (!contributorRole) {
		throw new Error(`role ${roleName} does not exist`)
	}
	const existingUserRole = await db.query.userRoles.findFirst({
		where: (userRoles, { and, eq }) =>
			and(eq(userRoles.userId, userId), eq(userRoles.roleId, contributorRole.id)),
	})

	if (!existingUserRole) {
		await db.insert(userRoles).values({
			userId: userId,
			roleId: contributorRole.id,
			active: true,
			createdAt: new Date(),
			updatedAt: new Date(),
			deletedAt: null,
		})
		console.debug(`user ${userId} now has role ${roleName}`)
	} else {
		console.debug(`user already has role ${roleName}`)
	}
}

// Check the pause and the legacy destination before either local mutation.
// In local mode neither a provider account nor the PG pool is needed.
async function profileMirror(userId: string) {
	if (process.env.EGGHEAD_BUILDER_PROFILE_WRITES_PAUSED === 'true') {
		throw new TRPCError({
			code: 'PRECONDITION_FAILED',
			message: 'Profile writes are paused',
		})
	}
	if (localProfilesEnabled()) return null
	const accountId = await eggheadAccountId(userId)
	if (!accountId) {
		throw new TRPCError({
			code: 'INTERNAL_SERVER_ERROR',
			message: 'No egghead account found',
		})
	}
	const { eggheadPgQuery } = await import('@/db/eggheadPostgres')
	return { accountId, eggheadPgQuery }
}

type UpdateProfileData = {
	userId: string
	name: string
	twitter: string
	website: string
	bio: string
	blueSky: string
}

export async function updateContributorProfile(data: UpdateProfileData) {
	const mirror = await profileMirror(data.userId)
	const { userId, name, twitter, website, bio, blueSky } = data
	const fields = { twitter, website, bio, blueSky }

	await db.transaction(async (tx) => {
		await tx.update(users).set({ name }).where(eq(users.id, userId))

		// The unique (userId, type) key targets the instructor profile. Merge
		// at write time so a concurrent change to another field survives.
		await tx
			.insert(profiles)
			.values({
				id: crypto.randomUUID(),
				userId,
				type: 'instructor',
				fields,
			})
			.onDuplicateKeyUpdate({
				set: {
					fields: sql`JSON_MERGE_PATCH(COALESCE(${profiles.fields}, JSON_OBJECT()), CAST(${JSON.stringify(fields)} AS JSON))`,
				},
			})
	})

	if (mirror) {
		await mirror.eggheadPgQuery(
			'UPDATE instructors SET twitter = $1, website = $2, bio_short = $3 WHERE user_id = $4',
			[twitter, website, bio, mirror.accountId],
		)
	}
}

export async function updateInstructorAccount(data: {
	userId: string
	slackChannelId: string
	slackId: string
}) {
	const mirror = await profileMirror(data.userId)
	const { userId, slackChannelId, slackId } = data
	const fields = { slackChannelId, slackId }
	await db
		.update(users)
		.set({
			fields: sql`JSON_MERGE_PATCH(COALESCE(${users.fields}, JSON_OBJECT()), CAST(${JSON.stringify(fields)} AS JSON))`,
		})
		.where(eq(users.id, userId))

	if (mirror) {
		await mirror.eggheadPgQuery(
			'UPDATE instructors SET slack_group_id = $1, slack_id = $2 WHERE user_id = $3',
			[slackChannelId, slackId, mirror.accountId],
		)
	}
}
