/**
 * Circuit breaker for outbound webhook delivery (#573)
 *
 * `WebhookService` already retries with exponential backoff, but backoff alone
 * does not stop the bleeding: once a destination starts refusing every delivery,
 * every transaction in the system keeps spending `maxAttempts` round trips and
 * `maxDelayMs` of sleep per event, for an endpoint that is already known to be
 * dead. A dead webhook that is never retried again is a dead webhook that never
 * comes back either — and the endpoint may well have been fixed in the meantime.
 *
 * This is the standard three-state breaker:
 *
 *   closed     → traffic flows; consecutive failures are counted
 *   open       → traffic is refused immediately, with no network call at all
 *   half-open  → one trial request is let through to test the water
 *
 * The half-open state is the part that matters and the part that is usually
 * missing. Without it, a breaker that trips stays tripped forever and the only
 * recovery is a human noticing and restarting something. Here the breaker moves
 * itself from open to half-open after `recoveryAfterMs` (24 hours by default), so
 * a destination that was down overnight is given exactly one chance to prove
 * itself on the first transaction of the morning. One request, not a flood: if
 * that trial fails the breaker re-opens for another full period.
 *
 * State is per-destination-URL rather than global, because the failure of one
 * merchant's endpoint says nothing about another's. Today the service is
 * configured with a single `WEBHOOK_URL`, but keying on the URL costs nothing
 * and means per-merchant routing needs no rewrite here.
 *
 * Why this is not `src/utils/circuitBreaker.ts`
 * ------------------------------------------------
 * That module wraps a single operation in an `opossum` breaker keyed by
 * `provider:operation`, configured from `providerSettingsService`, and reported
 * through the `provider_circuit_breaker_*` metrics. A merchant's webhook
 * endpoint is not a provider, and its configuration does not live in provider
 * settings, so reusing it would mean inventing a fake "webhook" provider to
 * satisfy the key space and would file webhook state alongside provider health.
 *
 * The integration shape differs too, which is the real obstacle. `opossum` wants
 * to own the whole call: execute it, classify the result, and run a fallback if
 * it rejects. Here the breaker has to be consulted *before* an existing
 * multi-attempt retry loop and told the verdict *after* the loop gives up — the
 * loop is the thing being protected, not the thing the breaker is wrapping.
 * Modelling that through `executeWithCircuitBreaker` would mean either running
 * the retries inside the fallback (so a failure looked like a successful
 * fallback) or duplicating the retry loop to give the breaker something to own.
 *
 * The state machine itself is the conventional one and is small enough to read
 * in a sitting, which is the property worth having in a component whose failure
 * mode is "stop delivering webhooks".
 *
 * Breaker state is persisted to Redis with a 7-day TTL (#1043). Keeping it only
 * in-process meant every deploy reset all breakers to closed, so a dead endpoint
 * was re-probed immediately and failover was delayed until the next failure.
 * Persisting the record lets state survive restarts and lets new instances
 * inherit the health status of dead endpoints. Redis is best-effort: if it is
 * unavailable the breaker falls back to in-process state rather than failing
 * deliveries.
 */

import { webhookCircuitBreakerState, webhookCircuitBreakerTransitionsTotal } from "../utils/metrics";
import type { WebhookLogger } from "./webhook";
import { getRedisClient } from "../utils/redis";

export type CircuitState = "closed" | "open" | "half_open";

/** Why the breaker moved. Recorded as a metric label and a log field. */
export type CircuitTransitionReason =
  | "failure_threshold"
  | "recovery_probe"
  | "probe_succeeded"
  | "probe_failed"
  | "manual_reset"
  | "half_open_inflight";

export interface CircuitBreakerSnapshot {
  url: string;
  state: CircuitState;
  consecutiveFailures: number;
  totalFailures: number;
  totalSuccesses: number;
  /** Consecutive failures needed to trip. */
  failureThreshold: number;
  /** How long the breaker stays open before allowing a probe. */
  recoveryAfterMs: number;
  openedAt: string | null;
  /** When the breaker will next allow a trial request, if open. */
  nextProbeAt: string | null;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  /** Set while a half-open probe is in flight, to keep the gate to one request. */
  probeInFlight: boolean;
}

interface BreakerRecord {
  state: CircuitState;
  consecutiveFailures: number;
  totalFailures: number;
  totalSuccesses: number;
  openedAt: number | null;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  probeInFlight: boolean;
}

export interface CircuitBreakerOptions {
  /**
   * Consecutive failed deliveries before the breaker opens.
   * @default 10
   */
  failureThreshold?: number;
  /**
   * How long the breaker stays open before permitting a half-open probe.
   * @default 24 hours, per the recovery window in #573.
   */
  recoveryAfterMs?: number;
  now?: () => number;
  logger?: WebhookLogger;
}

const DEFAULT_FAILURE_THRESHOLD = 10;
const DEFAULT_RECOVERY_AFTER_MS = 24 * 60 * 60 * 1000;
/** Persisted breaker state expires after 7 days (#1043). */
const STATE_TTL_SECONDS = 7 * 24 * 60 * 60;
const STATE_KEY_PREFIX = "webhook:circuit_breaker:";

/** Sentinel returned by `acquirePermission` to mean "call the circuit". */
export const CIRCUIT_CLOSED = "closed" as const;
/** Do not call the circuit. */
export const CIRCUIT_OPEN = "open" as const;
/** Call the circuit, but only this one caller. */
export const CIRCUIT_HALF_OPEN = "half_open" as const;

export type CircuitPermission = typeof CIRCUIT_CLOSED | typeof CIRCUIT_OPEN | typeof CIRCUIT_HALF_OPEN;

const noopLogger: WebhookLogger = {
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

export class WebhookCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly recoveryAfterMs: number;
  private readonly now: () => number;
  private readonly logger: WebhookLogger;
  private readonly breakers = new Map<string, BreakerRecord>();

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = positiveInt(
      options.failureThreshold,
      positiveInt(
        parseInt(process.env.WEBHOOK_CIRCUIT_FAILURE_THRESHOLD || "", 10),
        DEFAULT_FAILURE_THRESHOLD,
      ),
    );
    this.recoveryAfterMs = positiveInt(
      options.recoveryAfterMs,
      positiveInt(
        parseInt(process.env.WEBHOOK_CIRCUIT_RECOVERY_MS || "", 10),
        DEFAULT_RECOVERY_AFTER_MS,
      ),
    );
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? noopLogger;
  }

  private stateKey(url: string): string {
    return `${STATE_KEY_PREFIX}${url}`;
  }

  /**
   * Load persisted breaker state from Redis, falling back to the in-process
   * record when Redis is unavailable or the key has expired.
   */
  private async loadRecord(url: string): Promise<BreakerRecord> {
    const cached = this.breakers.get(url);
    if (cached) {
      return cached;
    }
    let entry: BreakerRecord | undefined;
    try {
      const redis = getRedisClient();
      if (redis) {
        const raw = await redis.get(this.stateKey(url));
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<BreakerRecord>;
          entry = {
            state: parsed.state === "open" || parsed.state === "half_open" ? parsed.state : "closed",
            consecutiveFailures: parsed.consecutiveFailures ?? 0,
            totalFailures: parsed.totalFailures ?? 0,
            totalSuccesses: parsed.totalSuccesses ?? 0,
            openedAt: parsed.openedAt ?? null,
            lastFailureAt: parsed.lastFailureAt ?? null,
            lastSuccessAt: parsed.lastSuccessAt ?? null,
            lastError: parsed.lastError ?? null,
            probeInFlight: parsed.probeInFlight ?? false,
          };
        }
      }
    } catch (error) {
      this.logger.warn("Failed to load webhook circuit breaker state from Redis", {
        url,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!entry) {
      entry = {
        state: "closed",
        consecutiveFailures: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        openedAt: null,
        lastFailureAt: null,
        lastSuccessAt: null,
        lastError: null,
        probeInFlight: false,
      };
    }
    this.breakers.set(url, entry);
    return entry;
  }

  /** Persist the current breaker record to Redis with a 7-day TTL. */
  private async persistRecord(url: string, record: BreakerRecord): Promise<void> {
    try {
      const redis = getRedisClient();
      if (!redis) {
        return;
      }
      await redis.set(this.stateKey(url), JSON.stringify(record), "EX", STATE_TTL_SECONDS);
    } catch (error) {
      this.logger.warn("Failed to persist webhook circuit breaker state to Redis", {
        url,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private record(url: string): BreakerRecord {
    let entry = this.breakers.get(url);
    if (!entry) {
      entry = {
        state: "closed",
        consecutiveFailures: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        openedAt: null,
        lastFailureAt: null,
        lastSuccessAt: null,
        lastError: null,
        probeInFlight: false,
      };
      this.breakers.set(url, entry);
    }
    return entry;
  }

  /**
   * Publish the current state to the gauge.
   *
   * Every state is written every time, not just the active one. Setting only
   * the current state would leave a stale `1` behind for the state just left
   * behind, and a dashboard would show `open` and `closed` at the same time —
   * which is precisely the moment a human looks at this metric to decide
   * whether the breaker is hurting them.
   *
   * Deliberately unlabelled by URL. With a single configured `WEBHOOK_URL` the
   * series count is three either way, and per-destination detail lives in the
   * admin snapshot instead, where a human is actually reading it. Adding a `url`
   * label later would be the right move if destinations ever become
   * per-merchant and the cardinal

/* … truncated 7857 chars — edit only what you need near the top … */
