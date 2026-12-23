import logger from "../utils/logger";

/**
 * Exponential backoff retries for transient failures (network, timeouts, 5xx).
 * Permanent errors (validation, insufficient funds, etc.) are not retried.
 */

const TRANSIENT_HINTS =
  /econnreset|etimedout|econnrefused|enotfound|network|socket|timeout|temporar|unavailable|429|502|503|504|fetch failed|aborted/i;

const PERMANENT_HINTS =
  /invalid|insufficient|bad request|malformed|unauthorized|forbidden|not found|wrong\s+number|duplicate|rejected|bad\s+request|400|401|403|404|422/i;

export function isTransientError(error: unknown, provider?: string): boolean {
  let innerError = error;
  if (error && typeof error === "object" && "originalError" in error && (error as any).originalError) {
    innerError = (error as any).originalError;
  }

  if (provider && innerError && typeof innerError === "object" && "response" in innerError) {
    const status = (innerError as any).response?.status;
    if (status) {
      const p = provider.toLowerCase();
      if (p === "mtn") {
        if (status === 400 || status === 401 || status === 404 || status === 409) return false;
      } else if (p === "airtel" || p === "orange") {
        if (status === 400 || status === 401) return false;
      }
      if (status >= 500 || status === 429) return true;
    }
  }

  const msg =
    error instanceof Error
      ? `${error.message} ${(error as NodeJS.ErrnoException).code ?? ""} ${innerError instanceof Error ? innerError.message : String(innerError)}`
      : String(error);

  if (PERMANENT_HINTS.test(msg)) return false;
  return TRANSIENT_HINTS.test(msg);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Thrown instead of retrying when the next attempt would miss the deadline. */
export class RetryDeadlineExceededError extends Error {
  constructor(
    public readonly deadline: Date,
    public readonly lastError?: unknown,
  ) {
    const reason =
      lastError === undefined
        ? ""
        : `: ${lastError instanceof Error ? lastError.message : String(lastError)}`;
    super(`SLA deadline ${deadline.toISOString()} exceeded${reason}`);
    this.name = "RetryDeadlineExceededError";
  }
}

/** True when work starting `delayMs` from now would begin at or after the deadline. */
export function wouldMissDeadline(
  deadline: Date | undefined,
  delayMs = 0,
): deadline is Date {
  return deadline !== undefined && Date.now() + delayMs >= deadline.getTime();
}

export interface WithRetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  /** Upper bound on any single backoff delay. Defaults to no cap. */
  maxDelayMs?: number;
  /**
   * "none" (default): wait exactly the exponential delay.
   * "full": wait a uniformly random delay in [0, exponential delay], so many
   * callers failing at once do not all retry at the same instant.
   */
  jitter?: "none" | "full";
  /** Random source in [0, 1), injectable for tests. Defaults to Math.random. */
  random?: () => number;
  provider?: string;
  /** No retry is scheduled at or after this time. The first attempt always runs. */
  deadline?: Date;
  /** Called after a failed attempt when another attempt will follow */
  onRetry?: (info: { attempt: number; error: unknown }) => void | Promise<void>;
}

/**
 * Delay to wait after failed attempt `attempt` (1-based):
 * `min(maxDelayMs, baseDelayMs * 2^(attempt-1))`, then jittered if requested.
 */
export function computeBackoffDelay(
  attempt: number,
  options: Pick<WithRetryOptions, "baseDelayMs" | "maxDelayMs" | "jitter" | "random">,
): number {
  const exponential = options.baseDelayMs * Math.pow(2, attempt - 1);
  const capped =
    options.maxDelayMs !== undefined
      ? Math.min(options.maxDelayMs, exponential)
      : exponential;
  if (options.jitter === "full") {
    const random = options.random ?? Math.random;
    return Math.floor(random() * capped);
  }
  return capped;
}

/**
 * Runs `fn` up to `maxAttempts` times. After attempt `k` fails with a transient
 * error, waits `computeBackoffDelay(k)` ms before the next attempt.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: WithRetryOptions,
): Promise<T> {
  const { maxAttempts, onRetry } = options;
  if (maxAttempts < 1) throw new Error("maxAttempts must be at least 1");

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const canRetry =
        isTransientError(error, options.provider) && attempt < maxAttempts;
      if (!canRetry) throw error;

      const delayMs = computeBackoffDelay(attempt, options);
      if (wouldMissDeadline(options.deadline, delayMs)) {
        throw new RetryDeadlineExceededError(options.deadline, error);
      }

      logger.warn(
        {
          attempt,
          maxAttempts,
          error: error instanceof Error ? error.message : error,
        },
        "[retry] transient failure, backing off",
      );
      await onRetry?.({ attempt, error });
      await sleep(delayMs);
    }
  }
  throw lastError;
}
