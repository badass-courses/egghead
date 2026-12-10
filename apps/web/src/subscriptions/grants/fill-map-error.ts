export type GrantMapFailureStage = "plan" | "begin" | "read" | "insert" | "count" | "commit";
export interface GrantMapDriverMetadata {
  readonly code?: string;
  readonly errno?: number;
}

function metadata(error: unknown): GrantMapDriverMetadata {
  if (typeof error !== "object" || error === null) return {};
  // Do not invoke error getters or copy message/sql/sqlMessage/cause/stack.
  const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value;
  const errno: unknown = Object.getOwnPropertyDescriptor(error, "errno")?.value;
  return {
    ...(typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? { code } : {}),
    ...(typeof errno === "number" && Number.isInteger(errno) && errno >= 0 && errno <= 65535
      ? { errno }
      : {}),
  };
}

/** Safe across the exported helper boundary; batch indexes are zero-based. */
export class GrantMapTransactionError extends Error {
  override readonly name = "GrantMapTransactionError";
  readonly stage: GrantMapFailureStage;
  readonly batchIndex: number | null;
  readonly code: string | undefined;
  readonly errno: number | undefined;
  readonly rollback: GrantMapDriverMetadata | undefined;

  constructor(
    stage: GrantMapFailureStage,
    batchIndex: number | null,
    error: unknown,
    rollbackFailure?: { error: unknown },
  ) {
    super(
      "Grant map transaction failed at " +
        stage +
        (batchIndex === null ? "" : "; batch " + batchIndex),
    );
    this.stage = stage;
    this.batchIndex = batchIndex;
    const safe = metadata(error);
    this.code = safe.code;
    this.errno = safe.errno;
    this.rollback = rollbackFailure ? metadata(rollbackFailure.error) : undefined;
  }
}
