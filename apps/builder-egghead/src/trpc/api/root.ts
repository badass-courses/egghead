import { createCallerFactory, createTRPCRouter } from '@/trpc/api/trpc'
import { deviceVerificationRouter } from './routers/device-verification'

export const appRouter = createTRPCRouter({
	deviceVerification: deviceVerificationRouter,
})

export type AppRouter = typeof appRouter
export const createCaller = createCallerFactory(appRouter)
