import type { AuthSqlConnection, AuthSqlPool } from "./auth-database";

/** Run on one auth connection: committed when `operation` returns, rolled back
 * when it throws.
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
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
