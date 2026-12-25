import { db } from '@/db'
import { accounts, users } from '@/db/schema'
import {
	localProfilesEnabled,
	updateContributorProfile,
	updateInstructorAccount,
} from '@/lib/users'
import { activeRoles } from '@/server/active-roles'
import { getServerAuthSession } from '@/server/auth'
import { createTRPCRouter, publicProcedure } from '@/trpc/api/trpc'
import { TRPCError } from '@trpc/server'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import { isEmpty } from '@coursebuilder/nodash'

export const usersRouter = createTRPCRouter({
	githubConnected: publicProcedure.query(async ({ ctx, input }) => {
		const token = await getServerAuthSession()
		if (!token.session?.user) return false

		const userAccounts = await db.query.accounts.findMany({
			where: and(
				eq(accounts.userId, token.session.user.id),
				eq(accounts.provider, 'github'),
			),
		})

		return !isEmpty(userAccounts)
	}),
	updateProfile: publicProcedure
		.input(
			z.object({
				userId: z.string(),
				name: z.string(),
				twitter: z.string(),
				website: z.string(),
				blueSky: z.string(),
				bio: z.string(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const token = await getServerAuthSession()
			const signedInUser = token.session?.user
			if (!signedInUser)
				throw new TRPCError({
					message: 'Not authenticated',
					code: 'UNAUTHORIZED',
				})

			// Only the account itself, or an admin, may change a profile.
			if (signedInUser.id !== input.userId && token.ability.cannot('manage', 'all')) {
				throw new TRPCError({
					message: 'Not allowed to edit this profile',
					code: 'FORBIDDEN',
				})
			}

			const fullUser = await db.query.users.findFirst({
				where: eq(users.id, input.userId),
				with: {
					roles: {
						with: {
							role: true,
						},
					},
				},
			})

			const local = localProfilesEnabled()
			const assignments = fullUser?.roles ?? []
			const targetRoles = local
				? activeRoles(assignments)
				: assignments.map(({ role }) => role)
			const isContributor = targetRoles.some((role) => role.name === 'contributor')
			// Only a contributor's profile is stored, so anyone else is told no.
			if (!isContributor) {
				throw new TRPCError({ code: 'FORBIDDEN', message: 'Only contributors have a profile to save.' })
			}

			try {
				await updateContributorProfile(input)
			} catch (error) {
				if (error instanceof TRPCError) throw error
				throw new TRPCError({
					message: 'Failed to update contributor profile',
					code: 'INTERNAL_SERVER_ERROR',
				})
			}

			return {
				name: input.name,
				twitter: input.twitter,
				website: input.website,
				bio: input.bio,
				blueSky: input.blueSky,
			}
		}),
	updateInstructorAccount: publicProcedure
		.input(
			z.object({
				userId: z.string(),
				slackChannelId: z.string(),
				slackId: z.string(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const token = await getServerAuthSession()
			const user = token.session?.user

			if (!user)
				throw new TRPCError({
					message: 'Not authenticated',
					code: 'UNAUTHORIZED',
				})

			if (token.ability.cannot('manage', 'all'))
				throw new TRPCError({
					message: 'Not authorized',
					code: 'FORBIDDEN',
				})

			const target = await db.query.users.findFirst({
				columns: { id: true },
				where: eq(users.id, input.userId),
			})
			if (!target) throw new TRPCError({ code: 'NOT_FOUND' })

			try {
				await updateInstructorAccount(input)
			} catch (error) {
				if (error instanceof TRPCError) throw error
				throw new TRPCError({
					message: 'Failed to update instructor account',
					code: 'INTERNAL_SERVER_ERROR',
				})
			}

			return {
				slackChannelId: input.slackChannelId,
				slackId: input.slackId,
			}
		}),
})
