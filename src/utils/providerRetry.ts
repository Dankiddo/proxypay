/**
 * Central provider retry utility — Issues #1052 / #1053.
 *
 * Two responsibilities:
 *
 * 1. Error classification (#1053): permanent provider errors (4xx bad
 *    request / auth failures) must never be retried — the retry would fail
 *    identically. Transient errors (5xx, timeouts, connection resets) are
 *    retryable. HTTP 408 (request timeout) and 429 (rate limited) are the
 *    two 4xx statuses that do indicate a temporary condition.
 *
 * 2. Exponential backoff (#1052): retries wait
 *    delay = Math.min(100 * 2^attempt, 10000) milliseconds so a provider
 *    under outage is not flooded with back-to-back retries.
 */

export type ProviderErrorClass = "transient" | "permanent";

/** Base delay for the exponential backoff curve (ms). */
const BACKOFF_BASE_MS = 100;
/** Upper bound for any single retry delay (ms). */
const BACKOFF_CAP_MS = 10_000;

/** Default retry budget when the caller does not specify one. */
export const DEFAULT_PROVIDER_MAX_ATTEMPTS = 3;

/**
 * Network / transport error codes that are always worth retrying: they mean
 * the request never reached a definitive provider answer.
 */
const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ECONNABORTED",
]);

/** 4xx statuses that still represent a temporary condition. */
const TRANSIENT_HTTP_STATUSES = new Set([408, 429]);

interface ErrorShape {
  code?: string;
  name?: string;
  message?: string;
  response?: { status?: number };
  status?: number;
}

function toErrorShape(error: unknown): ErrorShape {
  if (!error) return {};
  if (typeof error === "object") return error as ErrorShape;
  return { message: String(error) };
}

/**
 * Best-effort HTTP status extraction. Handles axios rejections
 * (error.response.status), provider clients that surface `status` directly,
 * and plain Errors whose message embeds the status
 * (e.g. "Orange direct auth failed with status 401").
 */
export function extractHttpStatus(error: unknown): number | null {
  const shape = toErrorShape(error);

  const status =
    shape.response?.status ??
    (typeof shape.status === "number" ? shape.status : undefined);

  if (typeof status === "number") return status;

  const match = /status (\d{3})/i.exec(shape.message ?? "");
  if (match) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isFinite(parsed)) return parsed;
  }

  return null;
}

/**
 * Classifies an HTTP status: 5xx plus 408/429 are transient, every other
 * 4xx answer is a permanent failure the caller must not retry.
 */
export function classifyHttpStatus(status: number): ProviderErrorClass {
  if (status >= 500) return "transient";
  if (status >= 400) {
    return TRANSIENT_HTTP_STATUSES.has(status) ? "transient" : "permanent";
  }
  // Non-error statuses have no retry classification of their own.
  return "transient";
}

/**
 * Classifies any thrown provider error as transient (retry with backoff) or
 * permanent (fail fast — a retry would fail identically).
 */
export function classifyProviderError(error: unknown): ProviderErrorClass {
  const shape = toErrorShape(error);

  const code = typeof shape.code === "string" ? shape.code : undefined;
  if (code && TRANSIENT_ERROR_CODES.has(code)) return "transient";

  const name = shape.name ?? "";
  if (name === "AbortError" || name === "SessionTimeoutError") return "transient";

  const message = (shape.message ?? "").toLowerCase();
  if (message.includes("timeout") || message.includes("timed out")) {
    return "transient";
  }
  if (message.includes("network error") || message.includes("socket hang up")) {
    return "transient";
  }

  const status = extractHttpStatus(error);
  if (status !== null && status >= 400) {
    return classifyHttpStatus(status);
  }

  // Unknown shape: keep retrying — worst case the retry budget is exhausted.
  return "transient";
}

/** True when the error is transient and may be retried with backoff. */
export function isTransientProviderError(error: unknown): boolean {
  return classifyProviderError(error) === "transient";
}

/** True when the error is permanent and must fail immediately. */
export function isPermanentProviderError(error: unknown): boolean {
  return classifyProviderError(error) === "permanent";
}

/**
 * Exponential backoff delay for a 1-based attempt number:
 * delay = Math.min(100 * 2^attempt, 10000) milliseconds.
 */
export function providerBackoffDelayMs(
  attempt: number,
  baseMs = BACKOFF_BASE_MS,
  capMs = BACKOFF_CAP_MS,
): number {
  const boundedAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(baseMs * 2 ** boundedAttempt, capMs);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ProviderRetryOptions {
  /** Total attempts including the first try. */
  maxAttempts?: number;
  /** Predicate deciding which errors may be retried. */
  shouldRetry?: (error: unknown) => boolean;
  /** Delay in ms before the next attempt (receives the 1-based attempt). */
  backoffMs?: (attempt: number) => number;
  /** Optional observer invoked before each retry wait. */
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

/**
 * Runs `fn` with exponential backoff. Permanent errors short-circuit the
 * loop immediately; transient errors are retried up to `maxAttempts`.
 */
export async function retryWithProviderBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  options: ProviderRetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = DEFAULT_PROVIDER_MAX_ATTEMPTS,
    shouldRetry = isTransientProviderError,
    backoffMs = providerBackoffDelayMs,
    onRetry,
  } = options;

  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;

      if (attempt >= maxAttempts || !shouldRetry(error)) {
        throw error;
      }

      const delayMs = backoffMs(attempt);
      onRetry?.(error, attempt, delayMs);
      await sleep(delayMs);
    }
  }

  throw lastError ?? new Error("Provider request failed after retries");
}
