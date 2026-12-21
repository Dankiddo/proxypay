/**
 * Version Compatibility Layer and Adapter Factory
 *
 * Provides adapters for bridging different API versions and transforming
 * requests/responses between versions.
 */

import {
  ProviderApiVersion,
  CompatibilityMapping,
  CompatibilityLevel,
  TransactionContext,
  VersionedOperationResult,
} from "./types";
import logger from "../../../utils/logger";

/**
 * Safe fallback defaults used when a provider response is missing fields
 * or arrives with an unrecognized schema. Callers always receive a
 * consistent shape instead of silently incomplete data.
 */
const RESPONSE_FALLBACK_DEFAULTS = {
  transactionId: null as string | null,
  externalId: null as string | null,
  status: "unknown",
  amount: 0,
  currency: "XAF",
  timestamp: null as string | null,
  errorMessage: null as string | null,
} as const;

/**
 * Known response schema signatures per version. Used to detect the
 * version/schema of an incoming provider payload before transforming.
 */
const KNOWN_RESPONSE_FIELDS: Record<ProviderApiVersion, string[]> = {
  [ProviderApiVersion.V1]: [
    "transaction_id",
    "external_id",
    "status",
    "amount",
    "currency",
    "timestamp",
    "error_message",
  ],
  [ProviderApiVersion.V2]: [
    "transactionId",
    "externalId",
    "status",
    "amount",
    "currency",
    "timestamp",
    "errorMessage",
  ],
};

/**
 * Required fields that must be present for a response to be considered
 * complete for a given version.
 */
const REQUIRED_RESPONSE_FIELDS: Record<ProviderApiVersion, string[]> = {
  [ProviderApiVersion.V1]: ["transaction_id", "status", "amount"],
  [ProviderApiVersion.V2]: ["transactionId", "status", "amount"],
};

/**
 * Shape summary of a payload for structured error logging.
 */
interface PayloadShape {
  type: string;
  keys?: string[];
  keyCount?: number;
}

function describePayloadShape(payload: unknown): PayloadShape {
  if (payload === null) {
    return { type: "null" };
  }
  if (Array.isArray(payload)) {
    return { type: "array", keyCount: payload.length };
  }
  if (typeof payload === "object") {
    const keys = Object.keys(payload as Record<string, unknown>);
    return { type: "object", keys, keyCount: keys.length };
  }
  return { type: typeof payload };
}

/**
 * Compatibility adapter for transforming between API versions
 */
export class CompatibilityAdapter {
  private mappings: Map<string, CompatibilityMapping> = new Map();
  private compatibilityCache: Map<string, CompatibilityLevel> = new Map();

  constructor() {
    this.initializeMappings();
  }

  /**
   * Initialize default compatibility mappings
   */
  private initializeMappings(): void {
    // V1 -> V2 mapping
    this.registerMapping({
      sourceVersion: ProviderApiVersion.V1,
      targetVersion: ProviderApiVersion.V2,
      requestMapper: this.mapRequestV1ToV2.bind(this),
      responseMapper: this.mapResponseV2ToV1.bind(this),
    });

    // V2 -> V1 mapping (fallback)
    this.registerMapping({
      sourceVersion: ProviderApiVersion.V2,
      targetVersion: ProviderApiVersion.V1,
      requestMapper: this.mapRequestV2ToV1.bind(this),
      responseMapper: this.mapResponseV1ToV2.bind(this),
    });
  }

  /**
   * Register a custom compatibility mapping
   */
  registerMapping(mapping: CompatibilityMapping): void {
    const key = `${mapping.sourceVersion}_to_${mapping.targetVersion}`;
    this.mappings.set(key, mapping);
    // Clear cache when mapping changes
    this.compatibilityCache.clear();
    logger.info(
      `Registered compatibility mapping: ${mapping.sourceVersion} -> ${mapping.targetVersion}`
    );
  }

  /**
   * Transform request from source version to target version
   */
  transformRequest(
    request: unknown,
    sourceVersion: ProviderApiVersion,
    targetVersion: ProviderApiVersion
  ): unknown {
    if (sourceVersion === targetVersion) {
      return request;
    }

    const key = `${sourceVersion}_to_${targetVersion}`;
    const mapping = this.mappings.get(key);

    if (!mapping) {
      logger.warn(
        `No mapping found for ${sourceVersion} -> ${targetVersion}, returning request as-is`
      );
      return request;
    }

    try {
      return mapping.requestMapper(request);
    } catch (error) {
      logger.error(
        `Error transforming request from ${sourceVersion} to ${targetVersion}:`,
        error
      );
      throw error;
    }
  }

  /**
   * Detect the API version/schema of an incoming provider response payload.
   * Returns null when the schema is unrecognized.
   */
  detectResponseVersion(response: unknown): ProviderApiVersion | null {
    if (typeof response !== "object" || response === null || Array.isArray(response)) {
      return null;
    }

    const payload = response as Record<string, unknown>;
    const keys = Object.keys(payload);

    // Explicit version marker takes precedence if present
    const explicitVersion = payload.apiVersion ?? payload.api_version ?? payload.version;
    if (typeof explicitVersion === "string") {
      const normalized = explicitVersion.toLowerCase();
      if (normalized === "v1" || normalized === "1" || normalized === "1.0") {
        return ProviderApiVersion.V1;
      }
      if (normalized === "v2" || normalized === "2" || normalized === "2.0") {
        return ProviderApiVersion.V2;
      }
      return null;
    }

    // Otherwise infer from field naming conventions
    const v1Matches = KNOWN_RESPONSE_FIELDS[ProviderApiVersion.V1].filter((f) =>
      keys.includes(f)
    ).length;
    const v2Matches = KNOWN_RESPONSE_FIELDS[ProviderApiVersion.V2].filter((f) =>
      keys.includes(f)
    ).length;

    if (v1Matches === 0 && v2Matches === 0) {
      return null;
    }
    return v2Matches > v1Matches ? ProviderApiVersion.V2 : ProviderApiVersion.V1;
  }

  /**
   * Emit a structured ops alert for an unrecognized or incomplete provider
   * response so operations can be notified of provider API drift.
   */
  private alertOps(
    reason: "unrecognized_version" | "missing_required_fields" | "invalid_payload",
    expectedVersion: ProviderApiVersion,
    response: unknown,
    missingFields?: string[]
  ): void {
    const alert = {
      event: "provider_api_version_mismatch",
      reason,
      expectedVersion,
      receivedVersion: this.detectResponseVersion(response),
      payloadShape: describePayloadShape(response),
      missingFields: missingFields ?? [],
      timestamp: new Date().toISOString(),
    };

    logger.error(
      `Provider API version mismatch (${reason}): expected ${expectedVersion}, ` +
        `received ${alert.receivedVersion ?? "unknown"} ` +
        `(payload shape: ${JSON.stringify(alert.payloadShape)})`,
      alert
    );

    // Emit a metric/alert hook if a tracer is available on the logger.
    const tracer = (logger as unknown as { tracer?: { recordEvent?: Function } }).tracer;
    if (tracer && typeof tracer.recordEvent === "function") {
      try {
        tracer.recordEvent("provider_api_version_mismatch", alert);
      } catch {
        // Never let alerting failures break response handling
      }
    }
  }

  /**
   * Transform response from target version back to source version format.
   * Detects the provider response schema first; on unknown versions or
   * missing required fields it logs a structured error, alerts ops, and
   * degrades gracefully by mapping available fields with safe defaults.
   */
  transformResponse(
    response: unknown,
    sourceVersion: ProviderApiVersion,
    targetVersion: ProviderApiVersion
  ): unknown {
    if (sourceVersion === targetVersion) {
      return response;
    }

    // Validate payload is an object before attempting detection/transform
    if (typeof response !== "object" || response === null || Array.isArray(response)) {
      this.alertOps("invalid_payload", targetVersion, response);
      return this.buildFallbackResponse(sourceVersion);
    }

    const detectedVersion = this.detectResponseVersion(response);
    if (detectedVersion === null) {
      this.alertOps("unrecognized_version", targetVersion, response);
      // Degrade gracefully: map whatever fields are available
      return this.degradeResponse(response, sourceVersion);
    }

    if (detectedVersion !== targetVersion) {
      this.alertOps("unrecognized_version", targetVersion, response);
    }

    const requiredFields = REQUIRED_RESPONSE_FIELDS[detectedVersion];
    const payload = response as Record<string, unknown>;
    const missingFields = requiredFields.filter(
      (field) => payload[field] === undefined || payload[field] === null
    );
    if (missingFields.length > 0) {
      this.alertOps("missing_required_fields", targetVersion, response, missingFields);
    }

    const key = `${sourceVersion}_to_${targetVersion}`;
    const mapping = this.mappings.get(key);

    if (!mapping) {
      logger.warn(
        `No mapping found for ${sourceVersion} -> ${targetVersion}, degrading response with fallback fields`
      );
      return this.degradeResponse(response, sourceVersion);
    }

    try {
      return mapping.responseMapper(response);
    } catch (error) {
      logger.error(
        `Error transforming response from ${targetVersion} to ${sourceVersion}, degrading with fallback fields:`,
        error
      );
      this.alertOps("invalid_payload", targetVersion, response);
      return this.degradeResponse(response, sourceVersion);
    }
  }

  /**
   * Build a fully-defaulted response shape for the given target version.
   */
  private buildFallbackResponse(targetVersion: ProviderApiVersion): unknown {
    if (targetVersion === ProviderApiVersion.V1) {
      return {
        transaction_id: RESPONSE_FALLBACK_DEFAULTS.transactionId,
        external_id: RESPONSE_FALLBACK_DEFAULTS.externalId,
        status: RESPONSE_FALLBACK_DEFAULTS.status,
        amount: RESPONSE_FALLBACK_DEFAULTS.amount,
        currency: RESPONSE_FALLBACK_DEFAULTS.currency,
        timestamp: RESPONSE_FALLBACK_DEFAULTS.timestamp,
        error_message: RESPONSE_FALLBACK_DEFAULTS.errorMessage,
      };
    }
    return {
      transactionId: RESPONSE_FALLBACK_DEFAULTS.transactionId,
      externalId: RESPONSE_FALLBACK_DEFAULTS.externalId,
      status: RESPONSE_FALLBACK_DEFAULTS.status,
      amount: RESPONSE_FALLBACK_DEFAULTS.amount,
      currency: RESPONSE_FALLBACK_DEFAULTS.currency,
      timestamp: RESPONSE_FALLBACK_DEFAULTS.timestamp,
      errorMessage: RESPONSE_FALLBACK_DEFAULTS.errorMessage,
    };
  }

  /**
   * Gracefully degrade an unrecognized response by mapping any available
   * fields (in either naming convention) and filling the rest with defaults.
   */
  private degradeResponse(
    response: unknown,
    targetVersion: ProviderApiVersion
  ): unknown {
    if (typeof response !== "object" || response === null || Array.isArray(response)) {
      return this.buildFallbackResponse(targetVersion);
    }

    const payload = response as Record<string, unknown>;
    const pick = (...candidates: string[]): unknown => {
      for (const candidate of candidates) {
        if (payload[candidate] !== undefined && payload[candidate] !== null) {
          return payload[candidate];
        }
      }
      return undefined;
    };

    const transactionId =
      pick("transactionId", "transaction_id") ?? RESPONSE_FALLBACK_DEFAULTS.transactionId;
    const externalId =
      pick("externalId", "external_id") ?? RESPONSE_FALLBACK_DEFAULTS.externalId;
    const status = pick("status") ?? RESPONSE_FALLBACK_DEFAULTS.status;
    const amount = pick("amount") ?? RESPONSE_FALLBACK_DEFAULTS.amount;
    const currency = pick("currency") ?? RESPONSE_FALLBACK_DEFAULTS.currency;
    const timestamp = pick("timestamp") ?? RESPONSE_FALLBACK_DEFAULTS.timestamp;
    const errorMessage =
      pick("errorMessage", "error_message") ?? RESPONSE_FALLBACK_DEFAULTS.errorMessage;

    if (targetVersion === ProviderApiVersion.V1) {
      return {
        transaction_id: transactionId,
        external_id: externalId,
        status,
        amount,
        currency,
        timestamp,
        error_message: errorMessage,
      };
    }
    return {
      transactionId,
      externalId,
      status,
      amount,
      currency,
      timestamp,
      errorMessage,
    };
  }

  /**
   * Get compatibility level between versions
   */
  getCompatibilityLevel(
    sourceVersion: ProviderApiVersion,
    targetVersion: ProviderApiVersion
  ): CompatibilityLevel {
    if (sourceVersion === targetVersion) {
      return CompatibilityLevel.FULL;
    }

    const cacheKey = `${sourceVersion}_to_${targetVersion}`;
    if (this.compatibilityCache.has(cacheKey)) {
      return this.compatibilityCache.get(cacheKey)!;
    }

    const mapping = this.mappings.get(cacheKey);
    const level = mapping ? CompatibilityLevel.COMPATIBLE : CompatibilityLevel.UNSUPPORTED;

    this.compatibilityCache.set(cacheKey, level);
    return level;
  }

  /**
   * Check if a feature is supported in the target version
   */
  isFeatureSupported(
    feature: string,
    targetVersion: ProviderApiVersion
  ): boolean {
    // Extended features only in V2+
    const v2Features = ["batch_operations", "webhooks", "async_status"];
    if (targetVersion === ProviderApiVersion.V1) {
      return !v2Features.includes(feature);
    }
    return true;
  }

  /**
   * Map V1 request to V2 format
   */
  private mapRequestV1ToV2(request: unknown): unknown {
    if (typeof request !== "object" || request === null) {
      return request;
    }

    const v1Req = request as Record<string, unknown>;

    // V1 uses snake_case, V2 uses camelCase
    return {
      phoneNumber: v1Req.phone_number,
      amount: v1Req.amount,
      currency: v1Req.currency || "XAF",
      externalId: v1Req.external_id,
      description: v1Req.description,
      callbackUrl: v1Req.callback_url,
      metadata: v1Req.metadata,
    };
  }

  /**
   * Map V2 response back to V1 format.
   * Validates input and fills missing fields with safe defaults.
   */
  private mapResponseV2ToV1(response: unknown): unknown {
    if (typeof response !== "object" || response === null || Array.isArray(response)) {
      return this.buildFallbackResponse(ProviderApiVersion.V1);
    }

    const v2Res = response as Record<string, unknown>;

    // V2 uses camelCase, V1 uses snake_case
    return {
      transaction_id: v2Res.transactionId ?? RESPONSE_FALLBACK_DEFAULTS.transactionId,
      external_id: v2Res.externalId ?? RESPONSE_FALLBACK_DEFAULTS.externalId,
      status: v2Res.status ?? RESPONSE_FALLBACK_DEFAULTS.status,
      amount: v2Res.amount ?? RESPONSE_FALLBACK_DEFAULTS.amount,
      currency: v2Res.currency ?? RESPONSE_FALLBACK_DEFAULTS.currency,
      timestamp: v2Res.timestamp ?? RESPONSE_FALLBACK_DEFAULTS.timestamp,
      error_message: v2Res.errorMessage ?? RESPONSE_FALLBACK_DEFAULTS.errorMessage,
    };
  }

  /**
   * Map V2 request to V1 format
   */
  private mapRequestV2ToV1(request: unknown): unknown {
    if (typeof request !== "object" || request === null) {
      return request;
    }

    const v2Req = request as Record<string, unknown>;

    // V2 uses camelCase, V1 uses snake_case
    return {
      phone_number: v2Req.phoneNumber,
      amount: v2Req.amount,
      currency: v2Req.currency || "XAF",
      external_id: v2Req.externalId,
      description: v2Req.description,
      callback_url: v2Req.callbackUrl,
      metadata: v2Req.metadata,
    };
  }

  /**
   * Map V1 response back to V2 format.
   * Validates input and fills missing fields with safe defaults.
   */
  private mapResponseV1ToV2(response: unknown): unknown {
    if (typeof response !== "object" || response === null || Array.isArray(response)) {
      return this.buildFallbackResponse(ProviderApiVersion.V2);
    }

    const v1Res = response as Record<string, unknown>;

    // V1 uses snake_case, V2 uses camelCase
    return {
      transactionId: v1Res.transaction_id ?? RESPONSE_FALLBACK_DEFAULTS.transactionId,
      externalId: v1Res.external_id ?? RESPONSE_FALLBACK_DEFAULTS.externalId,
      status: v1Res.status ?? RESPONSE_FALLBACK_DEFAULTS.status,
      amount: v1Res.amount ?? RESPONSE_FALLBACK_DEFAULTS.amount,
      currency: v1Res.currency ?? RESPONSE_FALLBACK_DEFAULTS.currency,
      timestamp: v1Res.timestamp ?? RESPONSE_FALLBACK_DEFAULTS.timestamp,
      errorMessage: v1Res.error_message ?? RESPONSE_FALLBACK_DEFAULTS.errorMessage,
    };
  }
}

/**
 * Version adapter factory for creating versioned provider wrappers
 */
export class VersionAdapterFactory {
  private adapter: CompatibilityAdapter;
  private executionMetrics: Map<string, ExecutionMetrics> = new Map();

  constructor(compatibilityAdapter?: CompatibilityAdapter) {
    this.adapter = compatibilityAdapter || new CompatibilityAdapter();
  }

  /**
   * Wrap a provider with version adaptation
   */
  wrapProvider<T extends Record<string, unknown>>(
    provider: T,
    sourceVersion: ProviderApiVersion,
    targetVersion: ProviderApiVersion
  ): T {
    if (sourceVersion === targetVersion) {
      return provider;
    }

    // Create proxy to intercept method calls
    return new Proxy(provider, {
      apply: (target, thisArg, args) => {
        if (typeof target === "function") {
          return this.executeWithTransform(
            target as Function,
            args,
            sourceVersion,
            targetVersion
          );
        }
        return Reflect.apply(target as Function, thisArg, args);
      },
    }) as T;
  }

  /**
   * Execute a provider method with request/response transformation
   */
  async executeWithTransform(
    method: Function,
    args: unknown[],
    sourceVersion: ProviderApiVersion,
    targetVersion: ProviderApiVersion
  ): Promise<unknown> {
    const startTime = Date.now();
    const metricsKey = `${method.name}_${sourceVersion}_to_${targetVersion}`;

    try {
      // Transform request
      const transformedArgs = args.map((arg) =>
        this.adapter.transformRequest(arg, sourceVersion, targetVersion)
      );

      // Execute method
      const result = await method.apply(null, transformedArgs);

      // Transform response
      const transformedResult = this.adapter.transformResponse(
        result,
        sourceVersion,
        targetVersion
      );

      this.recordMetric(metricsKey, Date.now() - startTime, true);
      return transformedResult;
    } catch (error) {
      this.recordMetric(metricsKey, Date.now() - startTime, false, error);
      throw error;
    }
  }

  /**
   * Record execution metrics for a transformation
   */
  private recordMetric(
    key: string,
    durationMs: number,
    success: boolean,
    error?: unknown
  ): void {
    const metrics = this.executionMetrics.get(key) || {
      calls: 0,
      successes: 0,
      failures: 0,
      totalDurationMs: 0,
      lastError: null,
    };

    metrics.calls++;
    metrics.totalDurationMs += durationMs;

    if (success) {
      metrics.successes++;
    } else {
      metrics.failures++;
      metrics.lastError = error instanceof Error ? error.message : String(error);
    }

    this.executionMetrics.set(key, metrics);
  }

  /**
   * Get execution metrics for a transformation
   */
  getMetrics(key?: string): Record<string, ExecutionMetrics> {
    if (key) {
      return { [key]: this.executionMetrics.get(key) || this.emptyMetrics() };
    }
    return Object.fromEntries(this.executionMetrics);
  }

  /**
   * Get average latency for a transformation
   */
  getAverageLatency(key: string): number {
    const metrics = this.executionMetrics.get(key);
    if (!metrics || metrics.calls === 0) {
      return 0;
    }
    return metrics.totalDurationMs / metrics.calls;
  }

  /**
   * Reset metrics
   */
  resetMetrics(): void {
    this.executionMetrics.clear();
  }

  private emptyMetrics(): ExecutionMetrics {
    return {
      calls: 0,
      successes: 0,
      failures: 0,
      totalDurationMs: 0,
      lastError: null,
    };
  }
}

/**
 * Execution metrics for tracking performance
 */
interface ExecutionMetrics {
  calls: number;
  successes: number;
  failures: number;
  totalDurationMs: number;
  lastError: string | null;
}

/**
 * Global compatibility adapter instance
 */
let globalAdapter: CompatibilityAdapter | null = null;

/**
 * Get or create global compatibility adapter
 */
export function getGlobalCompatibilityAdapter(): CompatibilityAdapter {
  if (!globalAdapter) {
    globalAdapter = new CompatibilityAdapter();
  }
  return globalAdapter;
}

/**
 * Get or create global version adapter factory
 */
export function getGlobalVersionAdapterFactory(): VersionAdapterFactory {
  return new VersionAdapterFactory(getGlobalCompatibilityAdapter());
}
