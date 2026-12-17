import { createClient, RedisClientType } from "redis";
import { healthCheckResponseTimeSeconds } from "../../../utils/metrics";
import logger from "../../../utils/logger";

// ─── Public types ─────────────────────────────────────────────────────────────

export type ProviderName = "mtn" | "airtel" | "orange";
export type ProviderStatus = "up" | "down";

export interface ProviderHealth {
  status: ProviderStatus;
  /** Wall-clock milliseconds for the ping round-trip.
   *  null when the request never completed (network error / timeout). */
  responseTime: number | null;
}

export interface MobileMoneyHealthResult {
  providers: Record<ProviderName, ProviderHealth>;
}

// ─── Provider configuration ───────────────────────────────────────────────────

export interface ProviderConfig {
  name: ProviderName;
  /**
   * A lightweight endpoint to HEAD/GET.
   * Prefer a /ping or /status path; an auth endpoint is an acceptable fallback
   * since it returns a fast 4xx without executing business logic.
   */
  pingUrl: string;
  /** Abort the request after this many ms and treat the provider as "down". */
  timeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = Number(
  process.env.PROVIDER_HEALTH_TIMEOUT_MS ?? 5_000,
);

export const DEFAULT_PROVIDERS: ProviderConfig[] = [
  {
    name: "mtn",
    pingUrl:
      process.env.MTN_HEALTH_URL ??
      "https://sandbox.momodeveloper.mtn.com/v1_0/apiuser",
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    name: "airtel",
    pingUrl:
      process.env.AIRTEL_HEALTH_URL ??
      "https://openapi.airtel.africa/auth/oauth2/token",
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    name: "orange",
    pingUrl:
      process.env.ORANGE_HEALTH_URL ??
      "https://api.orange.com/orange-money-webpay/dev/v1/webpayment",
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
];

// ─── Structured logger ────────────────────────────────────────────────────────

type LogLevel = "info" | "warn" | "error";

function log(
  level: LogLevel,
  message: string,
  meta: Record<string, unknown> = {},
): void {
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    service: "mobilemoney-health",
    message,
    ...meta,
  });
  if (level === "error") {
    logger.error(line);
  } else if (level === "warn") {
    logger.warn(line);
  } else {
    logger.info(line);
  }
}

// ─── Cache (Redis + in-process fallback) ──────────────────────────────────────

const CACHE_KEY = "mobilemoney:health";
// Issue #1055 — a 5 minute cache hid provider outages for up to 5 minutes.
// The cache now defaults to 30 seconds so failover decisions are based on
// health data that is at most half a minute old.
const CACHE_TTL_SECONDS = Number(
  process.env.PROVIDER_HEALTH_CACHE_TTL_SECONDS ?? 30,
);

/** Lazily initialised Redis client — reuses the project's REDIS_URL. */
let redisClient: RedisClientType | null = null;

async function getRedisClient(): Promise<RedisClientType | null> {
  if (redisClient) return redisClient;
  if (!process.env.REDIS_URL) return null;

  try {
    const client = createClient({
      url: process.env.REDIS_URL,
    }) as RedisClientType;
    await client.connect();
    redisClient = client;
    return redisClient;
  } catch (err) {
    log("warn", "Redis unavailable — using in-process cache", {
      reason: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** In-process fallback (single-node only; fine for dev / small deployments). */
export const _inProcessCache: {
  result: MobileMoneyHealthResult | null;
  expiresAt: number;
} = { result: null, expiresAt: 0 };

async function getCached(): Promise<MobileMoneyHealthResult | null> {
  const client = await getRedisClient();
  if (client) {
    try {
      const raw = await client.get(CACHE_KEY);
      if (typeof raw === "string") {
        return JSON.parse(raw) as MobileMoneyHealthResult;
      }
    } catch {
      /* Redis read error → fall through to in-process */
    }
  }
  if (_inProcessCache.result && Date.now() < _inProcessCache.expiresAt) {
    return _inProcessCache.result;
  }
  return null;
}

async function setCached(result: MobileMoneyHealthResult): Promise<void> {
  const client = await getRedisClient();
  if (client) {
    try {
      await client.set(CACHE_KEY, JSON.stringify(result), {
        EX: CACHE_TTL_SECONDS,
      });
      return;
    } catch {
      /* Redis write error → fall through */
    }
  }
  _inProcessCache.result = result;
  _inProcessCache.expiresAt = Date.now() + CACHE_TTL_SECONDS * 1_000;
}

// ─── Immediate failover overrides (Issue #1055) ───────────────────────────────

/**
 * Provider marked degraded by a failing live request. Routing must stop
 * favoring the provider right away instead of waiting for the next
 * scheduled health check.
 */
export interface DegradedOverride {
  provider: ProviderName;
  reason: string;
  markedAt: string;
  expiresAt: number;
}

const DEGRADED_TTL_SECONDS = Number(
  process.env.PROVIDER_DEGRADED_OVERRIDE_TTL_SECONDS ?? 60,
);

const degradedOverrides = new Map<ProviderName, DegradedOverride>();

function degradedRedisKey(provider: ProviderName): string {
  return `${CACHE_KEY}:degraded:${provider}`;
}

function pruneExpiredOverrides(): void {
  const now = Date.now();
  for (const [provider, override] of degradedOverrides) {
    if (override.expiresAt <= now) {
      degradedOverrides.delete(provider);
    }
  }
}

/** Records an override both in-process and in Redis (best effort). */
async function persistOverride(
  override: DegradedOverride,
): Promise<void> {
  degradedOverrides.set(override.provider, override);

  const client = await getRedisClient();
  if (!client) return;
  try {
    await client.set(degradedRedisKey(override.provider), override.reason, {
      EX: DEGRADED_TTL_SECONDS,
    });
  } catch {
    /* Redis write error → in-process override still applies */
  }
}

async function removePersistedOverride(provider: ProviderName): Promise<void> {
  degradedOverrides.delete(provider);

  const client = await getRedisClient();
  if (!client) return;
  try {
    await client.del(degradedRedisKey(provider));
  } catch {
    /* Redis delete error → ignore */
  }
}

async function invalidateHealthCache(): Promise<void> {
  _inProcessCache.result = null;
  _inProcessCache.expiresAt = 0;

  const client = await getRedisClient();
  if (!client) return;
  try {
    await client.del(CACHE_KEY);
  } catch {
    /* Redis delete error → ignore */
  }
}

function applyDegradedOverrides(
  result: MobileMoneyHealthResult,
): MobileMoneyHealthResult {
  pruneExpiredOverrides();
  if (degradedOverrides.size === 0) return result;

  const providers = { ...result.providers };
  for (const [provider, override] of degradedOverrides) {
    const current = providers[provider];
    if (current && current.status === "up") {
      providers[provider] = {
        status: "down",
        responseTime: current.responseTime,
      };
      log("warn", "Provider degraded by live request failure — routing failover applied", {
        provider,
        reason: override.reason,
        markedAt: override.markedAt,
        expiresAt: new Date(override.expiresAt).toISOString(),
      });
    }
  }
  return { providers };
}

/**
 * Immediate failover hook (Issue #1055). Callers invoke this as soon as a
 * provider request fails; the provider is reported as down for routing until
 * the override expires or a successful request clears it — no waiting for the
 * next scheduled health check.
 */
export async function markProviderDegraded(
  provider: ProviderName,
  reason: string,
): Promise<void> {
  const now = Date.now();
  await persistOverride({
    provider,
    reason: reason || "provider request failed",
    markedAt: new Date().toISOString(),
    expiresAt: now + DEGRADED_TTL_SECONDS * 1_000,
  });
  await invalidateHealthCache();
}

/** Clears a degradation override after a successful provider interaction. */
export async function markProviderHealthy(
  provider: ProviderName,
): Promise<void> {
  const hadOverride = degradedOverrides.has(provider);
  await removePersistedOverride(provider);
  if (hadOverride) {
    await invalidateHealthCache();
  }
}

// ─── Circuit breaker ──────────────────────────────────────────────────────────

/** Open circuit after this many consecutive failures. */
const FAILURE_THRESHOLD = 3;
/** Keep circuit open for this many ms before allowing a retry. */
const OPEN_DURATION_MS = 60_000;

interface CircuitState {
  failures: number;
  openUntil: number; // epoch ms; 0 = closed
}

export const _circuitMap = new Map<string, CircuitState>();

function getCircuit(provider: string): CircuitState {
  if (!_circuitMap.has(provider)) {
    _circuitMap.set(provider, { failures: 0, openUntil: 0 });
  }
  return _circuitMap.get(provider)!;
}

/**
 * Returns true while the circuit is open.
 * Transitions open → half-open automatically once OPEN_DURATION_MS elapses.
 */
function isCircuitOpen(provider: string): boolean {
  const state = getCircuit(provider);
  if (state.openUntil > Date.now()) return true;
  if (state.openUntil !== 0) {
    // Half-open: reset and let one probe through
    state.failures = 0;
    state.openUntil = 0;
  }
  return false;
}

function recordSuccess(provider: string): void {
  const state = getCircuit(provider);
  state.failures = 0;
  state.openUntil = 0;
}

function recordFailure(provider: string): void {
  const state = getCircuit(provider);
  state.failures += 1;
  if (state.failures >= FAILURE_THRESHOLD) {
    state.openUntil = Date.now() + OPEN_DURATION_MS;
    log("warn", "Circuit opened for provider", {
      provider,
      openUntil: new Date(state.openUntil).toISOString(),
      failures: state.failures,
    });
  }
}

// ─── Core ping ────────────────────────────────────────────────────────────────

/**
 * Pings one provider endpoint and returns its health.
 *
 * Status mapping:
 *   HTTP < 500  → "up"   (the API gateway / auth server is reachable)
 *   HTTP 5xx    → "down" (server error on the provider's side)
 *   Network err → "down", responseTime: null
 *   Timeout     → "down", responseTime: null
 *
 * Exported so individual provider checks can be unit-tested in isolation.
 */
export async function pingProvider(
  config: ProviderConfig,
  fetchFn: typeof fetch = fetch,
): Promise<ProviderHealth> {
  const { name, pingUrl, timeoutMs } = config;

  if (isCircuitOpen(name)) {
    log("warn", "Circuit open — skipping ping", { provider: name });
    return { status: "down", responseTime: null };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();

  try {
    const response = await fetchFn(pingUrl, {
      method: "GET",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    clearTimeout(timer);

    const responseTime = Date.now() - start;

    if (response.status < 500) {
      recordSuccess(name);
      healthCheckResponseTimeSeconds.observe(
        { provider: name, status: "up" },
        responseTime / 1000,
      );
      log("info", "Provider ping succeeded", {
        provider: name,
        httpStatus: response.status,
        responseTime,
      });
      return { status: "up", responseTime };
    }

    recordFailure(name);
    healthCheckResponseTimeSeconds.observe(
      { provider: name, status: "down" },
      responseTime / 1000,
    );
    log("error", "Provider returned server error", {
      provider: name,
      httpStatus: response.status,
      responseTime,
    });
    return { status: "down", responseTime };
  } catch (err) {
    clearTimeout(timer);
    recordFailure(name);

    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" ||
        err.message.toLowerCase().includes("abort"));

    log("error", "Provider ping failed", {
      provider: name,
      reason: isAbort
        ? "timeout"
        : err instanceof Error
          ? err.message
          : String(err),
    });

    healthCheckResponseTimeSeconds.observe(
      { provider: name, status: "error" },
      (Date.now() - start) / 1000,
    );
    return { status: "down", responseTime: null };
  }
}

// ─── Main export ──────────────────────────────────────────────────────────────

/**
 * Returns the aggregated health status of all mobile money providers.
 *
 * Suitable for inclusion in GET /health — it never rejects.
 *
 * Issue #1055 — `forceRefresh` bypasses the short cache so the watchdog job
 * always pings live, and any live-request degradation override overrides the
 * cached/scheduled verdict immediately.
 *
 * @param providers  Override the default list (useful in tests).
 * @param fetchFn    Override the fetch implementation (useful in tests).
 * @param forceRefresh  Skip the cache and ping providers live.
 */
export async function checkMobileMoneyHealth(
  providers: ProviderConfig[] = DEFAULT_PROVIDERS,
  fetchFn: typeof fetch = fetch,
  forceRefresh = false,
): Promise<MobileMoneyHealthResult> {
  if (!forceRefresh) {
    const cached = await getCached();
    if (cached) {
      log("info", "Returning cached mobile money health");
      return applyDegradedOverrides(cached);
    }
  }

  // Ping concurrently so a slow provider doesn't delay the others
  const results = await Promise.all(
    providers.map((p) => pingProvider(p, fetchFn)),
  );

  const providersMap = {} as Record<ProviderName, ProviderHealth>;
  providers.forEach((p, i) => {
    providersMap[p.name] = results[i];
    if (results[i].status === "down") {
      log("error", "Provider outage detected", {
        provider: p.name,
        responseTime: results[i].responseTime,
      });
    }
  });

  const result: MobileMoneyHealthResult = { providers: providersMap };
  await setCached(result);
  return applyDegradedOverrides(result);
}

// ─── Test-only helpers ────────────────────────────────────────────────────────
// Prefixed with _ to signal they are not part of the public API.

/** Clears the in-process cache.  Call in beforeEach. */
export function _clearCache(): void {
  _inProcessCache.result = null;
  _inProcessCache.expiresAt = 0;
}

/** Resets all circuit-breaker state.  Call in beforeEach. */
export function _resetCircuits(): void {
  _circuitMap.clear();
}

/** Clears degradation overrides.  Call in beforeEach. */
export function _clearDegradedOverrides(): void {
  degradedOverrides.clear();
}
