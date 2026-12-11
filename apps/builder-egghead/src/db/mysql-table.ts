import { mysqlTableCreator } from 'drizzle-orm/mysql-core'
import { withErasureIndexes } from './erasure-indexes'

/**
 * This is an example of how to use the multi-project schema feature of Drizzle ORM. Use the same
 * database instance for multiple projects.
 *
 * @see https://orm.drizzle.team/docs/goodies#multi-project-schema
 */
export const mysqlTable = withErasureIndexes(mysqlTableCreator(
	(name) => `${process.env.NEXT_PUBLIC_APP_NAME}_${name}`,
))
