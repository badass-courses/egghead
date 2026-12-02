// Read-only connection seam for Edge content and OpenGraph routes. Keep auth,
// identity workflows and Inngest registration out of this dependency graph.
import { env } from '@/env.mjs'
import { Client } from '@planetscale/database'
import { drizzle } from 'drizzle-orm/planetscale-serverless'
import * as schema from './schema'

export const db = drizzle(new Client({ url: env.DATABASE_URL }), { schema })
