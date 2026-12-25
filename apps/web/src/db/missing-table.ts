import { z } from "zod";

const NO_SUCH_TABLE = 1146;
const driverErrno = z.object({ errno: z.literal(NO_SUCH_TABLE) });

/** MySQL says the table doesn't exist: its reviewed DDL isn't applied yet.
 * No other failure matches, a refused read included.
 */
export const isMissingTableError = (error: unknown) => driverErrno.safeParse(error).success;
