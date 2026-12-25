import type { AuthSqlConnection, AuthSqlPool } from "./auth-database";

/** Run on one auth connection: committed when `operation` returns, rolled back
 * when it throws. A connection that cannot roll back is closed, so nothing it
 * left open reaches the pool, and the first error is the one thrown.
 */
export async function authTransaction<T>(
  operation: (connection: AuthSqlConnection) => Promise<T>,
  client: AuthSqlPool,
) {
  const connection = await client.getConnection();
  try {
    await connection.beginTransaction();
    const result = await operation(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback().catch(() => connection.destroy());
    throw error;
  } finally {
    connection.release();
  }
}
