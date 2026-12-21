/**
 * Pagination bounds for audit log queries.
 *
 * Audit tables can hold millions of rows per user, so every read must be
 * bounded: a missing limit falls back to the default, and a requested limit
 * is capped at the max so one call cannot load the whole table into memory.
 */

export const DEFAULT_AUDIT_LOG_PAGE_LIMIT = 100;
export const MAX_AUDIT_LOG_PAGE_LIMIT = 1000;

export interface AuditLogPagination {
  limit: number;
  offset: number;
}

export interface AuditLogPaginationOptions {
  defaultLimit?: number;
  maxLimit?: number;
}

/**
 * Normalize a requested limit/offset pair.
 *
 * - limit: non-numeric, missing or < 1 → default; above max → max.
 * - offset: non-numeric, missing or negative → 0.
 * Fractional values are truncated.
 */
export function normalizeAuditLogPagination(
  limit?: number | null,
  offset?: number | null,
  options: AuditLogPaginationOptions = {},
): AuditLogPagination {
  const maxLimit = options.maxLimit ?? MAX_AUDIT_LOG_PAGE_LIMIT;
  const defaultLimit = Math.min(
    options.defaultLimit ?? DEFAULT_AUDIT_LOG_PAGE_LIMIT,
    maxLimit,
  );

  const requestedLimit = Number.isFinite(limit) ? Math.trunc(limit as number) : NaN;
  const safeLimit =
    Number.isNaN(requestedLimit) || requestedLimit < 1
      ? defaultLimit
      : Math.min(requestedLimit, maxLimit);

  const requestedOffset = Number.isFinite(offset) ? Math.trunc(offset as number) : 0;
  const safeOffset = Math.max(requestedOffset, 0);

  return { limit: safeLimit, offset: safeOffset };
}
