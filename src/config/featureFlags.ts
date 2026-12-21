import { createHash } from 'crypto';
import { EventEmitter } from 'events';

/**
 * Feature flag service.
 *
 * Backed by Redis (for fast reads + caching) and/or the `feature_flags`
 * database table. Supports evaluation by user ID, region and rollout
 * percentage, per-user and per-org overrides, environment scoping and
 * kill-switch controls. Includes caching, audit/evaluation logging and a
 * typed API for checking flags at runtime.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FlagEnvironment = 'development' | 'staging' | 'production' | string;

export interface FlagContext {
  /** Unique user identifier used for percentage bucketing and overrides. */
  userId?: string;
  /** Organisation identifier used for overrides. */
  orgId?: string;
  /** Region / country code (e.g. "us-east", "EU"). */
  region?: string;
  /** Environment the code is running in. Defaults to config.environment. */
  environment?: FlagEnvironment;
  /** Arbitrary extra attributes for future targeting rules. */
  attributes?: Record<string, string | number | boolean>;
}

export interface FlagOverride {
  /** Force the flag on or off for the matching user/org. */
  enabled: boolean;
  /** Optional reason recorded in the audit log. */
  reason?: string;
}

export interface FlagRule {
  /** Regions this rule applies to. Empty/undefined means all regions. */
  regions?: string[];
  /** Environments this rule applies to. Empty/undefined means all. */
  environments?: FlagEnvironment[];
  /** Percentage (0-100) of matching traffic that receives the flag. */
  percentage?: number;
  /** Whether the flag is enabled for matching traffic. */
  enabled: boolean;
}

export interface FeatureFlagDefinition {
  key: string;
  description?: string;
  /** Master switch. When false the flag is always off. */
  enabled: boolean;
  /** Kill switch. When true the flag is immediately disabled everywhere. */
  killed?: boolean;
  /** Default value when no rule matches. */
  defaultValue: boolean;
  /** Environments where the flag is active. Empty/undefined means all. */
  environments?: FlagEnvironment[];
  /** Ordered targeting rules; first match wins. */
  rules?: FlagRule[];
  /** Per-user overrides keyed by userId. */
  userOverrides?: Record<string, FlagOverride>;
  /** Per-org overrides keyed by orgId. */
  orgOverrides?: Record<string, FlagOverride>;
  /** Percentage (0-100) rollout applied after rules/overrides. */
  rolloutPercentage?: number;
  /** ISO timestamp of last update. */
  updatedAt?: string;
  /** Who last updated the flag. */
  updatedBy?: string;
}

export interface FlagEvaluation {
  key: string;
  enabled: boolean;
  reason: FlagEvaluationReason;
  context: FlagContext;
  timestamp: string;
}

export type FlagEvaluationReason =
  | 'kill-switch'
  | 'flag-disabled'
  | 'environment-mismatch'
  | 'user-override'
  | 'org-override'
  | 'rule-match'
  | 'rollout-percentage'
  | 'default';

export interface AuditLogEntry {
  type: 'evaluation' | 'update' | 'kill-switch' | 'cache';
  flagKey: string;
  timestamp: string;
  actor?: string;
  context?: FlagContext;
  result?: boolean;
  reason?: string;
  details?: Record<string, unknown>;
}

export interface FeatureFlagStore {
  getFlag(key: string): Promise<FeatureFlagDefinition | null>;
  getAllFlags(): Promise<FeatureFlagDefinition[]>;
  setFlag(flag: FeatureFlagDefinition): Promise<void>;
  deleteFlag(key: string): Promise<void>;
}

export interface FeatureFlagCache {
  get(key: string): Promise<FeatureFlagDefinition | null>;
  set(key: string, flag: FeatureFlagDefinition, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

export interface FeatureFlagServiceOptions {
  store: FeatureFlagStore;
  cache?: FeatureFlagCache;
  environment?: FlagEnvironment;
  /** Cache TTL in seconds. Defaults to 30. */
  cacheTtlSeconds?: number;
  /** Whether to emit evaluation audit logs. Defaults to true. */
  auditEvaluations?: boolean;
  /** Optional audit sink; defaults to an in-memory ring buffer + emitter. */
  auditSink?: (entry: AuditLogEntry) => void | Promise<void>;
  /** Max entries kept in the in-memory audit buffer. Defaults to 1000. */
  auditBufferSize?: number;
}

// ---------------------------------------------------------------------------
// In-memory implementations (useful for tests / fallbacks)
// ---------------------------------------------------------------------------

export class InMemoryFeatureFlagStore implements FeatureFlagStore {
  private flags = new Map<string, FeatureFlagDefinition>();

  constructor(initial: FeatureFlagDefinition[] = []) {
    for (const flag of initial) {
      this.flags.set(flag.key, flag);
    }
  }

  async getFlag(key: string): Promise<FeatureFlagDefinition | null> {
    return this.flags.get(key) ?? null;
  }

  async getAllFlags(): Promise<FeatureFlagDefinition[]> {
    return Array.from(this.flags.values());
  }

  async setFlag(flag: FeatureFlagDefinition): Promise<void> {
    this.flags.set(flag.key, { ...flag, updatedAt: new Date().toISOString() });
  }

  async deleteFlag(key: string): Promise<void> {
    this.flags.delete(key);
  }
}

export class InMemoryFeatureFlagCache implements FeatureFlagCache {
  private entries = new Map<string, { flag: FeatureFlagDefinition; expiresAt: number }>();

  async get(key: string): Promise<FeatureFlagDefinition | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.flag;
  }

  async set(key: string, flag: FeatureFlagDefinition, ttlSeconds: number): Promise<void> {
    this.entries.set(key, {
      flag,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async clear(): Promise<void> {
    this.entries.clear();
  }
}

// ---------------------------------------------------------------------------
// Redis-backed store / cache (minimal structural client interface)
// ---------------------------------------------------------------------------

export interface RedisLikeClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode?: string, duration?: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
  keys(pattern: string): Promise<string[]>;
  mget?(keys: string[]): Promise<(string | null)[]>;
}

const REDIS_FLAG_PREFIX = 'feature_flags:flag:';
const REDIS_CACHE_PREFIX = 'feature_flags:cache:';

export class RedisFeatureFlagStore implements FeatureFlagStore {
  constructor(private readonly redis: RedisLikeClient) {}

  async getFlag(key: string): Promise<FeatureFlagDefinition | null> {
    const raw = await this.redis.get(`${REDIS_FLAG_PREFIX}${key}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as FeatureFlagDefinition;
    } catch {
      return null;
    }
  }

  async getAllFlags(): Promise<FeatureFlagDefinition[]> {
    const keys = await this.redis.keys(`${REDIS_FLAG_PREFIX}*`);
    if (keys.length === 0) return [];
    const values = this.redis.mget
      ? await this.redis.mget(keys)
      : await Promise.all(keys.map((k) => this.redis.get(k)));
    const flags: FeatureFlagDefinition[] = [];
    for (const raw of values) {
      if (!raw) continue;
      try {
        flags.push(JSON.parse(raw) as FeatureFlagDefinition);
      } catch {
        // skip malformed entries
      }
    }
    return flags;
  }

  async setFlag(flag: FeatureFlagDefinition): Promise<void> {
    const payload: FeatureFlagDefinition = {
      ...flag,
      updatedAt: new Date().toISOString(),
    };
    await this.redis.set(`${REDIS_FLAG_PREFIX}${flag.key}`, JSON.stringify(payload));
  }

  async deleteFlag(key: string): Promise<void> {
    await this.redis.del(`${REDIS_FLAG_PREFIX}${key}`);
  }
}

export class RedisFeatureFlagCache implements FeatureFlagCache {
  constructor(private readonly redis: RedisLikeClient) {}

  async get(key: string): Promise<FeatureFlagDefinition | null> {
    const raw = await this.redis.get(`${REDIS_CACHE_PREFIX}${key}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as FeatureFlagDefinition;
    } catch {
      return null;
    }
  }

  async set(key: string, flag: FeatureFlagDefinition, ttlSeconds: number): Promise<void> {
    await this.redis.set(
      `${REDIS_CACHE_PREFIX}${key}`,
      JSON.stringify(flag),
      'EX',
      Math.max(1, Math.floor(ttlSeconds)),
    );
  }

  async delete(key: string): Promise<void> {
    await this.redis.del(`${REDIS_CACHE_PREFIX}${key}`);
  }

  async clear(): Promise<void> {
    const keys = await this.redis.keys(`${REDIS_CACHE_PREFIX}*`);
    if (keys.length > 0) {
      await Promise.all(keys.map((k) => this.redis.del(k)));
    }
  }
}

// ---------------------------------------------------------------------------
// Hashing / bucketing helpers
// ---------------------------------------------------------------------------

/**
 * Deterministic hash of a flag key + user identifier mapped to 0-100.
 * Ensures a given user always lands in the same bucket for a flag.
 */
export function bucketFor(flagKey: string, userId: string): number {
  const hash = createHash('sha256').update(`${flagKey}:${userId}`).digest();
  // Use first 4 bytes as unsigned int.
  const value = hash.readUInt32BE(0);
  return (value / 0xffffffff) * 100;
}

// ---------------------------------------------------------------------------
// Feature flag service
// ---------------------------------------------------------------------------

export class FeatureFlagService extends EventEmitter {
  private readonly store: FeatureFlagStore;
  private readonly cache?: FeatureFlagCache;
  private readonly environment: FlagEnvironment;
  private readonly cacheTtlSeconds: number;
  private readonly auditEvaluations: boolean;
  private readonly auditSink?: (entry: AuditLogEntry) => void | Promise<void>;
  private readonly auditBuffer: AuditLogEntry[] = [];
  private readonly auditBufferSize: number;

  constructor(options: FeatureFlagServiceOptions) {
    super();
    this.store = options.store;
    this.cache = options.cache;
    this.environment = options.environment ?? process.env.NODE_ENV ?? 'development';
    this.cacheTtlSeconds = options.cacheTtlSeconds ?? 30;
    this.auditEvaluations = options.auditEvaluations ?? true;
    this.auditSink = options.auditSink;
    this.auditBufferSize = options.auditBufferSize ?? 1000;
  }

  // -------------------------------------------------------------------------
  // Public evaluation API
  // -------------------------------------------------------------------------

  /**
   * Evaluate a flag for the given context. Returns true/false.
   */
  async isEnabled(key: string, context: FlagContext = {}): Promise<boolean> {
    const evaluation = await this.evaluate(key, context);
    return evaluation.enabled;
  }

  /**
   * Evaluate a flag and return the full evaluation result including reason.
   */
  async evaluate(key: string, context: FlagContext = {}): Promise<FlagEvaluation> {
    const ctx: FlagContext = {
      ...context,
      environment: context.environment ?? this.environment,
    };

    const flag = await this.getFlag(key);

    let enabled = false;
    let reason: FlagEvaluationReason = 'default';

    if (!flag) {
      enabled = false;
      reason = 'default';
    } else if (flag.killed) {
      enabled = false;
      reason = 'kill-switch';
    } else if (!flag.enabled) {
      enabled = false;
      reason = 'flag-disabled';
    } else if (
      flag.environments &&
      flag.environments.length > 0 &&
      ctx.environment &&
      !flag.environments.includes(ctx.environment)
    ) {
      enabled = false;
      reason = 'environment-mismatch';
    } else {
      const result = this.evaluateFlag(flag, ctx);
      enabled = result.enabled;
      reason = result.reason;
    }

    const evaluation: FlagEvaluation = {
      key,
      enabled,
      reason,
      context: ctx,
      timestamp: new Date().toISOString(),
    };

    if (this.auditEvaluations) {
      this.recordAudit({
        type: 'evaluation',
        flagKey: key,
        timestamp: evaluation.timestamp,
        context: ctx,
        result: enabled,
        reason,
      });
    }

    this.emit('evaluated', evaluation);
    return evaluation;
  }

  /**
   * Evaluate multiple flags at once. Returns a map of key -> boolean.
   */
  async evaluateAll(
    keys: string[],
    context: FlagContext = {},
  ): Promise<Record<string, boolean>> {
    const results: Record<string, boolean> = {};
    await Promise.all(
      keys.map(async (key) => {
        results[key] = await this.isEnabled(key, context);
      }),
    );
    return results;
  }

  // -------------------------------------------------------------------------
  // Flag management API
  // -------------------------------------------------------------------------

  async getFlag(key: string): Promise<FeatureFlagDefinition | null> {
    if (this.cache) {
      const cached = await this.cache.get(key);
      if (cached) return cached;
    }

    const flag = await this.store.getFlag(key);
    if (flag && this.cache) {
      await this.cache.set(key, flag, this.cacheTtlSeconds);
    }
    return flag;
  }

  async getAllFlags(): Promise<FeatureFlagDefinition[]> {
    return this.store.getAllFlags();
  }

  async setFlag(flag: FeatureFlagDefinition, actor?: string): Promise<void> {
    const updated: FeatureFlagDefinition = {
      ...flag,
      updatedAt: new Date().toISOString(),
      updatedBy: actor ?? flag.updatedBy,
    };
    await this.store.setFlag(updated);
    if (this.cache) {
      await this.cache.set(updated.key, updated, this.cacheTtlSeconds);
    }
    this.recordAudit({
      type: 'update',
      flagKey: updated.key,
      timestamp: updated.updatedAt!,
      actor,
      details: { enabled: updated.enabled, killed: updated.killed },
    });
    this.emit('updated', updated);
  }

  async deleteFlag(key: string, actor?: string): Promise<void> {
    await this.store.deleteFlag(key);
    if (this.cache) {
      await this.cache.delete(key);
    }
    this.recordAudit({
      type: 'update',
      flagKey: key,
      timestamp: new Date().toISOString(),
      actor,
      details: { deleted: true },
    });
    this.emit('deleted', key);
  }

  /**
   * Kill switch: immediately disable a flag everywhere.
   */
  async killFlag(key: string, actor?: string): Promise<void> {
    const flag = await this.store.getFlag(key);
    if (!flag) {
      throw new Error(`Cannot kill unknown feature flag: ${key}`);
    }
    const updated: FeatureFlagDefinition = {
      ...flag,
      killed: true,
      updatedAt: new Date().toISOString(),
      updatedBy: actor ?? flag.updatedBy,
    };
    await this.store.setFlag(updated);
    if (this.cache) {
      await this.cache.set(key, updated, this.cacheTtlSeconds);
    }
    this.recordAudit({
      type: 'kill-switch',
      flagKey: key,
      timestamp: updated.updatedAt!,
      actor,
      details: { killed: true },
    });
    this.emit('killed', updated);
  }

  /**
   * Re-enable a previously killed flag.
   */
  async reviveFlag(key: string, actor?: string): Promise<void> {
    const flag = await this.store.getFlag(key);
    if (!flag) {
      throw new Error(`Cannot revive unknown feature flag: ${key}`);
    }
    const updated: FeatureFlagDefinition = {
      ...flag,
      killed: false,
      updatedAt: new Date().toISOString(),
      updatedBy: actor ?? flag.updatedBy,
    };
    await this.store.setFlag(updated);
    if (this.cache) {
      await this.cache.set(key, updated, this.cacheTtlSeconds);
    }
    this.recordAudit({
      type: 'kill-switch',
      flagKey: key,
      timestamp: updated.updatedAt!,
      actor,
      details: { killed: false },
    });
    this.emit('revived', updated);
  }

  /**
   * Set a per-user override for a flag.
   */
  async setUserOverride(
    key: string,
    userId: string,
    override: FlagOverride,
    actor?: string,
  ): Promise<void> {
    const flag = await this.requireFlag(key);
    const userOverrides = { ...(flag.userOverrides ?? {}), [userId]: override };
    await this.setFlag({ ...flag, userOverrides }, actor);
  }

  /**
   * Set a per-org override for a flag.
   */
  async setOrgOverride(
    key: string,
    orgId: string,
    override: FlagOverride,
    actor?: string,
  ): Promise<void> {
    const flag = await this.requireFlag(key);
    const orgOverrides = { ...(flag.orgOverrides ?? {}), [orgId]: override };
    await this.setFlag({ ...flag, orgOverrides }, actor);
  }

  /**
   * Update the rollout percentage for a flag.
   */
  async setRolloutPercentage(
    key: string,
    percentage: number,
    actor?: string,
  ): Promise<void> {
    if (percentage < 0 || percentage > 100) {
      throw new Error(`Rollout percentage must be between 0 and 100, got ${percentage}`);
    }
    const flag = await this.requireFlag(key);
    await this.setFlag({ ...flag, rolloutPercentage: percentage }, actor);
  }

  /**
   * Invalidate the cache for a flag (or all flags).
   */
  async invalidateCache(key?: string): Promise<void> {
    if (!this.cache) return;
    if (key) {
      await this.cache.delete(key);
    } else {
      await this.cache.clear();
    }
    this.recordAudit({
      type: 'cache',
      flagKey: key ?? '*',
      timestamp: new Date().toISOString(),
      details: { invalidated: true },
    });
  }

  // -------------------------------------------------------------------------
  // Audit log access
  // -------------------------------------------------------------------------

  getAuditLog(): AuditLogEntry[] {
    return [...this.auditBuffer];
  }

  clearAuditLog(): void {
    this.auditBuffer.length = 0;
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private async requireFlag(key: string): Promise<FeatureFlagDefinition> {
    const flag = await this.store.getFlag(key);
    if (!flag) {
      throw new Error(`Unknown feature flag: ${key}`);
    }
    return flag;
  }

  private evaluateFlag(
    flag: FeatureFlagDefinition,
    ctx: FlagContext,
  ): { enabled: boolean; reason: FlagEvaluationReason } {
    // 1. Per-user override takes highest precedence.
    if (ctx.userId && flag.userOverrides && ctx.userId in flag.userOverrides) {
      return {
        enabled: flag.userOverrides[ctx.userId].enabled,
        reason: 'user-override',
      };
    }

    // 2. Per-org override.
    if (ctx.orgId && flag.orgOverrides && ctx.orgId in flag.orgOverrides) {
      return {
        enabled: flag.orgOverrides[ctx.orgId].enabled,
        reason: 'org-override',
      };
    }

    // 3. Targeting rules (first match wins).
    if (flag.rules && flag.rules.length > 0) {
      for (const rule of flag.rules) {
        if (!this.ruleMatches(rule, ctx)) continue;

        if (rule.percentage !== undefined && rule.percentage < 100) {
          const bucket = this.bucketForContext(flag.key, ctx);
          if (bucket < rule.percentage) {
            return { enabled: rule.enabled, reason: 'rule-match' };
          }
          // Rule matched region/env but user is outside percentage.
          continue;
        }
        return { enabled: rule.enabled, reason: 'rule-match' };
      }
    }

    // 4. Global rollout percentage.
    if (flag.rolloutPercentage !== undefined && flag.rolloutPercentage < 100) {
      if (flag.rolloutPercentage <= 0) {
        return { enabled: false, reason: 'rollout-percentage' };
      }
      const bucket = this.bucketForContext(flag.key, ctx);
      return {
        enabled: bucket < flag.rolloutPercentage,
        reason: 'rollout-percentage',
      };
    }

    // 5. Default value.
    return { enabled: flag.defaultValue, reason: 'default' };
  }

  private ruleMatches(rule: FlagRule, ctx: FlagContext): boolean {
    if (rule.regions && rule.regions.length > 0) {
      if (!ctx.region || !rule.regions.includes(ctx.region)) {
        return false;
      }
    }
    if (rule.environments && rule.environments.length > 0) {
      if (!ctx.environment || !rule.environments.includes(ctx.environment)) {
        return false;
      }
    }
    return true;
  }

  private bucketForContext(flagKey: string, ctx: FlagContext): number {
    // Prefer userId for stable bucketing; fall back to orgId, then region.
    const identity = ctx.userId ?? ctx.orgId ?? ctx.region ?? 'anonymous';
    return bucketFor(flagKey, identity);
  }

  private recordAudit(entry: AuditLogEntry): void {
    this.auditBuffer.push(entry);
    if (this.auditBuffer.length > this.auditBufferSize) {
      this.auditBuffer.splice(0, this.auditBuffer.length - this.auditBufferSize);
    }
    if (this.auditSink) {
      try {
        const maybePromise = this.auditSink(entry);
        if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
          (maybePromise as Promise<void>).catch(() => {
            // Swallow audit sink errors to avoid breaking flag evaluation.
          });
        }
      } catch {
        // Swallow audit sink errors.
      }
    }
    this.emit('audit', entry);
  }
}

// ---------------------------------------------------------------------------
// Singleton factory
// ---------------------------------------------------------------------------

let defaultService: FeatureFlagService | null = null;

export interface CreateFeatureFlagServiceOptions extends FeatureFlagServiceOptions {
  /** If true, replaces the existing default singleton. */
  replaceDefault?: boolean;
}

export function createFeatureFlagService(
  options: CreateFeatureFlagServiceOptions,
): FeatureFlagService {
  const service = new FeatureFlagService(options);
  if (!defaultService || options.replaceDefault) {
    defaultService = service;
  }
  return service;
}

export function getFeatureFlagService(): FeatureFlagService {
  if (!defaultService) {
    throw new Error(
      'FeatureFlagService has not been initialised. Call createFeatureFlagService() first.',
    );
  }
  return defaultService;
}

export function setFeatureFlagService(service: FeatureFlagService | null): void {
  defaultService = service;
}

/**
 * Convenience helper for checking a flag using the default service.
 */
export async function isFeatureEnabled(
  key: string,
  context: FlagContext = {},
): Promise<boolean> {
  return getFeatureFlagService().isEnabled(key, context);
}

export default FeatureFlagService;

export type FeatureFlagContext = FlagContext;

/**
 * Initialize the default feature-flag service (in-memory store fallback)
 * before serving traffic. Safe to call repeatedly.
 */
export async function initializeFeatureFlags(): Promise<FeatureFlagService> {
  try {
    return getFeatureFlagService();
  } catch {
    return createFeatureFlagService({
      store: new InMemoryFeatureFlagStore(),
      cache: new InMemoryFeatureFlagCache(),
      environment: process.env.NODE_ENV ?? 'development',
    });
  }
}

/** Convenience facade over the default feature-flag service. */
export const featureFlags = {
  async isEnabled(key: string, context: FlagContext = {}): Promise<boolean> {
    const service = await initializeFeatureFlags();
    return service.isEnabled(key, context);
  },
  async evaluate(key: string, context: FlagContext = {}): Promise<FlagEvaluation> {
    const service = await initializeFeatureFlags();
    return service.evaluate(key, context);
  },
};
