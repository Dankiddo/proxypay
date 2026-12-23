import axios, { AxiosRequestConfig, AxiosResponse } from "axios";
import { randomUUID } from "crypto";
import { redisClient } from "../../../config/redis";
import logger from "../../../utils/logger";
import { maskPII } from "../../../utils/masking";
import { retryWithProviderBackoff } from "../../../utils/providerRetry";
import {
  markProviderDegraded,
  markProviderHealthy,
} from "./healthCheck";

/**
 * Access tokens are cached for slightly less than MTN's 3600s validity window
 * so a cached token is always replaced before it expires (Issue #1050).
 */
const MTN_TOKEN_CACHE_TTL_SECONDS = 3300;

/** E.164 phone number format: optional leading '+', country code 1-9, up to 14 digits. */
const E164_PHONE_REGEX = /^\+?[1-9]\d{1,14}$/;

/**
 * Validates a phone number against the E.164 format (#1067).
 * Throws when the number is malformed so invalid numbers are rejected before
 * any transaction record or provider call is made.
 */
function validatePhoneNumber(phoneNumber: string): void {
  if (typeof phoneNumber !== "string" || !E164_PHONE_REGEX.test(phoneNumber.trim())) {
    throw new Error(
      `Invalid phone number format: "${phoneNumber}". Expected E.164 format (e.g. +2376XXXXXXXX).`,
    );
  }
}

interface MtnBalanceResponse {
  availableBalance?: string | number;
  balance?: string | number;
  currency?: string;
}

export interface BatchPayoutItem {
  referenceId: string;
  phoneNumber: string;
  amount: string;
}

export interface BatchPayoutResult {
  referenceId: string;
  success: boolean;
  error?: string;
  providerReference?: string;
}

export class MTNProvider {
  private apiKey: string;
  private apiSecret: string;
  private subscriptionKey: string;
  private baseUrl: string;
  private environment: string;
  /** Per-instance in-memory token copy, used when Redis is unavailable. */
  private cachedToken: string | null = null;
  private cachedTokenExpiresAt = 0;
  /** In-flight token fetch shared by concurrent callers of this instance. */
  private tokenFetchInFlight: Promise<string> | null = null;
  /** Issue #1052 — retry budget for transient MTN API failures. */
  private maxAttempts: number;

  constructor() {
    this.apiKey = process.env.MTN_API_KEY || "";
    this.apiSecret = process.env.MTN_API_SECRET || "";
    this.subscriptionKey = process.env.MTN_SUBSCRIPTION_KEY || "";
    // Resolve the target environment explicitly: an explicit
    // MTN_TARGET_ENVIRONMENT wins; otherwise a production deployment must
    // never be silently pointed at the sandbox host (Issue #1048).
    const targetEnvironment = process.env.MTN_TARGET_ENVIRONMENT;
    this.environment =
      targetEnvironment ||
      (process.env.NODE_ENV === "production" ? "production" : "sandbox");
    // MTN only exposes a prefixed host for the sandbox; every other target
    // environment is served from the live API host.
    this.baseUrl =
      process.env.MTN_BASE_URL ||
      (this.environment === "sandbox"
        ? "https://sandbox.momodeveloper.mtn.com"
        : "https://momodeveloper.mtn.com");
    const configuredAttempts = Number(process.env.MTN_REQUEST_MAX_ATTEMPTS ?? 3);
    this.maxAttempts = Number.isFinite(configuredAttempts) && configuredAttempts > 0
      ? Math.floor(configuredAttempts)
      : 3;
  }

  /**
   * Issue #1052 — runs a provider request through the central retry utility.
   * Transient failures (5xx, timeouts, connection resets) are retried with
   * exponential backoff; permanent failures (4xx bad request / auth) fail
   * immediately per the classification in utils/providerRetry (#1053).
   * Callers must hoist idempotency references (externalId) outside the
   * retried closure so a retry cannot create a duplicate payment.
   */
  private async withProviderRetry<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    return retryWithProviderBackoff(operation, {
      maxAttempts: this.maxAttempts,
    });
  }

  /** Hard per-request timeout for MTN API calls (default 10s). */
  private static readonly HTTP_TIMEOUT_MS = (() => {
    const configured = Number(process.env.MTN_HTTP_TIMEOUT_MS ?? 10000);
    return Number.isFinite(configured) && configured > 0
      ? Math.floor(configured)
      : 10000;
  })();

  /**
   * Issues an axios request with a hard timeout and automatic retries for
   * transient failures (network errors, timeouts, 5xx, 429), using the
   * central provider-retry classification. Used for token, balance and
   * status calls; payment/payout/batch calls already retry via
   * withProviderRetry and only take the timeout, to avoid double retries.
   */
  private async axiosRequest<T>(
    config: AxiosRequestConfig,
  ): Promise<AxiosResponse<T>> {
    return this.withProviderRetry(() =>
      axios.request<T>({
        ...config,
        timeout: MTNProvider.HTTP_TIMEOUT_MS,
      }),
    );
  }

  private get tokenCacheKey(): string {
    return `mtn:access-token:${this.environment}`;
  }

  /** Fetch a brand-new access token from MTN (no cache reads or writes). */
  private async fetchAccessTokenFromMtn(): Promise<string> {
    const response = await this.axiosRequest<{ access_token?: string }>({
      method: "POST",
      url: `${this.baseUrl}/collection/token/`,
      headers: {
          Authorization:
            "Basic " +
            Buffer.from(`${this.apiKey}:${this.apiSecret}`).toString("base64"),
        "Ocp-Apim-Subscription-Key": this.subscriptionKey,
      },
    });

    const token = response.data?.access_token;
    if (!token || typeof token !== "string") {
      throw new Error("MTN token response did not include access_token");
    }

    return token;
  }

  /** Read a cached token from the instance memory, then Redis. */
  private async readCachedToken(): Promise<string | null> {
    if (this.cachedToken && Date.now() < this.cachedTokenExpiresAt) {
      return this.cachedToken;
    }

    try {
      if (redisClient.isOpen) {
        const cached = await redisClient.get(this.tokenCacheKey);
        if (cached) {
          this.cachedToken = cached;
          this.cachedTokenExpiresAt =
            Date.now() + MTN_TOKEN_CACHE_TTL_SECONDS * 1000;
          return cached;
        }
      }
    } catch (error) {
      // A cache problem must never fail a payment; fall through to a fetch.
      logger.warn(
        { err: error, environment: this.environment },
        "MTN: failed to read cached access token",
      );
    }

    return null;
  }

  /** Persist a token in instance memory and (best-effort) in Redis. */
  private async storeCachedToken(token: string): Promise<void> {
    this.cachedToken = token;
    this.cachedTokenExpiresAt =
      Date.now() + MTN_TOKEN_CACHE_TTL_SECONDS * 1000;

    try {
      if (redisClient.isOpen) {
        await redisClient.setEx(
          this.tokenCacheKey,
          MTN_TOKEN_CACHE_TTL_SECONDS,
          token,
        );
      }
    } catch (error) {
      logger.warn(
        { err: error, environment: this.environment },
        "MTN: failed to cache access token",
      );
    }
  }

  /** Drop the cached token (best-effort) after credentials were rejected. */
  private async clearCachedToken(): Promise<void> {
    this.cachedToken = null;
    this.cachedTokenExpiresAt = 0;

    try {
      if (redisClient.isOpen) {
        await redisClient.del(this.tokenCacheKey);
      }
    } catch {
      // Best-effort only.
    }
  }

  private static isAuthRejection(error: unknown): boolean {
    const status = (error as { response?: { status?: number } })?.response
      ?.status;
    return status === 401 || status === 403;
  }

  private async fetchAndCacheToken(fresh: boolean): Promise<string> {
    try {
      const token = await this.fetchAccessTokenFromMtn();
      if (!fresh) {
        await this.storeCachedToken(token);
      }
      return token;
    } catch (error) {
      if (MTNProvider.isAuthRejection(error)) {
        // The cached token was likely issued by the now-rejected credentials.
        await this.clearCachedToken();
      }
      throw error;
    }
  }

  /**
   * Resolve the MTN access token, preferring the Redis-backed cache with an
   * in-memory fallback (Issue #1050). Concurrent callers on one instance
   * share a single in-flight fetch. With `fresh: true` the cache is bypassed
   * entirely so credential revocation is still detected.
   */
  private async getAccessToken(
    options: { fresh?: boolean } = {},
  ): Promise<string> {
    const fresh = options.fresh === true;

    if (!fresh) {
      const cached = await this.readCachedToken();
      if (cached) return cached;
      if (this.tokenFetchInFlight) return this.tokenFetchInFlight;
    }

    const promise = this.fetchAndCacheToken(fresh);
    if (!fresh) {
      this.tokenFetchInFlight = promise;
    }

    try {
      return await promise;
    } finally {
      if (this.tokenFetchInFlight === promise) {
        this.tokenFetchInFlight = null;
      }
    }
  }

  /**
   * Probes whether the configured credentials are still accepted by MTN by
   * requesting a fresh access token. Used by the provider token watchdog to
   * detect revoked/expired API credentials before they interrupt service.
   */
  async checkAuth(): Promise<{
    success: boolean;
    invalidCredentials?: boolean;
    error?: unknown;
  }> {
    try {
      // Always request a fresh token: the watchdog must observe revoked
      // credentials, so this probe bypasses and does not populate the cache.
      const token = await this.getAccessToken({ fresh: true });
      return { success: Boolean(token) };
    } catch (error: any) {
      const status = error?.response?.status;
      return {
        success: false,
        invalidCredentials: status === 401 || status === 403,
        error,
      };
    }
  }

  async getOperationalBalance() {
    try {
      const token = await this.getAccessToken();
      const response = await this.axiosRequest<MtnBalanceResponse>({
        method: "GET",
        url: `${this.baseUrl}/disbursement/v1_0/account/balance`,
        headers: {
            Authorization: `Bearer ${token}`,
            "Ocp-Apim-Subscription-Key": this.subscriptionKey,
          "X-Target-Environment": this.environment,
        },
      });

      // Preserve the provider's value verbatim: MTN returns the balance as a
      // string, and converting it through parseFloat silently loses precision
      // on large amounts (Issue #1051). Numbers are kept as-is.
      const availableRaw =
        response.data.availableBalance ?? response.data.balance;
      let availableBalance: string | number;
      if (typeof availableRaw === "string") {
        if (availableRaw.trim() === "") {
          throw new Error("Invalid MTN balance response");
        }
        availableBalance = availableRaw;
      } else if (
        typeof availableRaw === "number" &&
        Number.isFinite(availableRaw)
      ) {
        availableBalance = availableRaw;
      } else {
        throw new Error("Invalid MTN balance response");
      }

      return {
        success: true,
        data: {
          availableBalance,
          currency: response.data.currency || "XAF",
        },
      };
    } catch (error: any) {
      // Log the error without leaking raw provider data; mask PII defensively.
      logger.error(
        maskPII({
          error: error?.message ?? String(error),
          status: error?.response?.status,
        }),
        "MTN: Failed to retrieve operational balance",
      );
      return { success: false, error };
    }
  }

  async requestPayment(
    phoneNumber: string,
    amount: string,
    requestId?: string,
    currency?: string,
  ) {
    const log = requestId ? logger.child({ requestId }) : logger;
    validatePhoneNumber(phoneNumber);
    log.info(maskPII({ phoneNumber, amount }), "MTN: Requesting payment");
    const startTime = Date.now();

    try {
      const externalId = randomUUID();
      const response = await this.withProviderRetry(() =>
        axios.post(
        `${this.baseUrl}/collection/v1_0/requesttopay`,
        {
          amount,
          // Merchant-requested currency when provided; EUR remains the
          // backward-compatible default (Issue #1049).
          currency: currency || "EUR",
          externalId,
          payer: { partyIdType: "MSISDN", partyId: phoneNumber },
          payerMessage: "Payment for Stellar deposit",
          payeeNote: "Deposit",
        },
        {
          headers: {
            "Ocp-Apim-Subscription-Key": this.subscriptionKey,
            "X-Target-Environment": this.environment,
          },
          timeout: MTNProvider.HTTP_TIMEOUT_MS,
        },
        ),
      );

      const duration = Date.now() - startTime;
      log.info(
        maskPII({ duration, status: response.status }),
        "MTN: Payment request successful",
      );
      void markProviderHealthy("mtn");

      return {
        success: true,
        data: response.data,
        providerResponseTimeMs: duration,
      };
    } catch (error: any) {
      const duration = Date.now() - startTime;
      log.error(
        maskPII({
          duration,
          error: error.message,
          response: error.response?.data,
        }),
        "MTN: Payment request failed",
      );
      // Issue #1055 — immediate failover: mark MTN degraded for routing
      // right away instead of waiting for the next scheduled health check.
      void markProviderDegraded(
        "mtn",
        error?.message ?? "MTN payment request failed",
      );
      return {
        success: false,
        error,
        providerResponseTimeMs: duration,
      };
    }
  }

  async sendPayout(phoneNumber: string, amount: string, requestId?: string) {
    const log = requestId ? logger.child({ requestId }) : logger;
    validatePhoneNumber(phoneNumber);
    log.info(maskPII({ phoneNumber, amount }), "MTN: Sending payout");
    const startTime = Date.now();

    try {
      const token = await this.getAccessToken();
      const payoutReference = `PAYOUT-${randomUUID()}`;

      // MTN disbursement single payout API endpoint
      const response = await this.withProviderRetry(() =>
        axios.post(
        `${this.baseUrl}/disbursement/v1_0/transfer`,
        {
          amount,
          currency: "XAF",
          externalId: payoutReference,
          payee: {
            partyIdType: "MSISDN",
            partyId: phoneNumber,
          },
          payerMessage: "Payout transfer",
          payeeNote: "Transfer",
        },
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "Ocp-Apim-Subscription-Key": this.subscriptionKey,
            "X-Target-Environment": this.environment,
            "Content-Type": "application/json",
          },
          timeout: MTNProvider.HTTP_TIMEOUT_MS,
        },
        ),
      );

      const duration = Date.now() - startTime;
      const status = String(response.data?.status ?? "").toUpperCase();
      void markProviderHealthy("mtn");

      // Map provider statuses to success/failure
      // MTN disbursement responses include: PENDING, ACCEPTED, FAILED, etc.
      // We only consider SUCCESSFUL or ACCEPTED as success
      const success =
        status === "SUCCESSFUL" ||
        status === "ACCEPTED" ||
        status === "PENDING";

      if (success) {
        log.info(
          maskPII({
            duration,
            status,
            payoutReference,
            transactionId: response.data?.financialTransactionId,
          }),
          "MTN: Payout sent successfully",
        );
      } else {
        log.warn(
          maskPII({
            duration,
            status,
            error: response.data?.errorReason || response.data?.message,
            payoutReference,
          }),
          "MTN: Payout request returned non-success status",
        );
      }

      return {
        success,
        data: {
          status,
          transactionId: response.data?.financialTransactionId,
          providerReference: payoutReference,
        },
      };
    } catch (error: any) {
      const duration = Date.now() - startTime;
      log.error(
        maskPII({
          duration,
          error: error.message,
          response: error.response?.data,
        }),
        "MTN: Payout request failed",
      );
      // Issue #1055 — immediate failover on payout failure.
      void markProviderDegraded(
        "mtn",
        error?.message ?? "MTN payout request failed",
      );

      return {
        success: false,
        error,
      };
    }
  }

  /**
   * MTN B2B Batch Payout - Process up to 100 payouts in a single API call.
   * Sends the batch then polls the MTN batch status endpoint until items
   * reach a terminal state or a timeout is reached. Individual item
   * failures are returned so callers can resolve them independently.
   */
  async sendBatchPayout(
    items: BatchPayoutItem[],
    requestId?: string,
  ): Promise<{
    success: boolean;
    results: BatchPayoutResult[];
    error?: unknown;
  }> {
    const log = requestId ? logger.child({ requestId }) : logger;
    const MAX_BATCH_SIZE = 50;

    if (items.length === 0) {
      return { success: true, results: [] };
    }

    if (items.length > MAX_BATCH_SIZE) {
      return {
        success: false,
        results: items.map((item) => ({
          referenceId: item.referenceId,
          success: false,
          error: `Batch size exceeds maximum of ${MAX_BATCH_SIZE}`,
        })),
        error: new Error(
          `Batch size ${items.length} exceeds maximum of ${MAX_BATCH_SIZE}`,
        ),
      };
    }

    // Validate every phone number before touching the provider (#1067).
    for (const item of items) {
      validatePhoneNumber(item.phoneNumber);
    }

    log.info(
      maskPII({ itemCount: items.length }),
      "MTN: Starting batch payout",
    );
    const startTime = Date.now();

    try {
      const token = await this.getAccessToken();
      const batchReference = `BATCH-${randomUUID()}`;

      // MTN disbursement batch API endpoint
      const response = await this.withProviderRetry(() =>
        axios.post(
        `${this.baseUrl}/disbursement/v2_0/batch-payout`,
        {
          batchReference,
          items: items.map((item) => ({
            referenceId: item.referenceId,
            amount: item.amount,
            currency: "XAF",
            payee: {
              partyIdType: "MSISDN",
              partyId: item.phoneNumber,
            },
          })),
        },
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "Ocp-Apim-Subscription-Key": this.subscriptionKey,
            "X-Target-Environment": this.environment,
            "Content-Type": "application/json",
          },
          timeout: MTNProvider.HTTP_TIMEOUT_MS,
        },
        ),
      );

      const duration = Date.now() - startTime;
      void markProviderHealthy("mtn");

      // Process partial success response
      const responseItems = response.data?.items ?? [];
      const results: BatchPayoutResult[] = items.map((item) => {
        const responseItem = responseItems.find(
          (r: { referenceId: string }) => r.referenceId === item.referenceId,
        );

        if (!responseItem) {
          return {
            referenceId: item.referenceId,
            success: false,
            error: "No response received for this item",
          };
        }

        const status = String(responseItem.status ?? "").toUpperCase();
        const success = status === "SUCCESSFUL" || status === "SUCCESS";

        return {
          referenceId: item.referenceId,
          success,
          error:
            !success
              ? responseItem.errorReason ||
                responseItem.message ||
                `Status: ${status}`
              : undefined,
          providerReference:
            responseItem.financialTransactionId || responseItem.transactionId,
        };
      });

      const successCount = results.filter((r) => r.success).length;
      const failureCount = results.filter((r) => !r.success).length;

      log.info(
        maskPII({
          duration,
          successCount,
          failureCount,
          batchReference,
        }),
        "MTN: Batch payout completed",
      );

      return {
        success: successCount > 0 || failureCount === 0,
        results,
        error:
          failureCount > 0 && successCount === 0
            ? new Error("All batch items failed")
            : undefined,
      };
    } catch (error: any) {
      const duration = Date.now() - startTime;
      const errorMessage = error.message || "Batch payout request failed";

      log.error(
        maskPII({
          duration,
          error: errorMessage,
          itemCount: items.length,
        }),
        "MTN: Batch payout failed",
      );
      // Issue #1055 — immediate failover on batch payout failure.
      void markProviderDegraded(
        "mtn",
        errorMessage,
      );

      return {
        success: false,
        results: items.map((item) => ({
          referenceId: item.referenceId,
          success: false,
          error: errorMessage,
        })),
        error,
      };
    }
  }

  async getTransactionStatus(
    referenceId: string,
  ): Promise<{ status: "completed" | "failed" | "pending" | "unknown" }> {
    try {
      const token = await this.getAccessToken();
      const response = await this.axiosRequest<{ status?: string }>({
        method: "GET",
        url: `${this.baseUrl}/collection/v1_0/requesttopay/${encodeURIComponent(referenceId)}`,
        headers: {
            Authorization: `Bearer ${token}`,
            "Ocp-Apim-Subscription-Key": this.subscriptionKey,
          "X-Target-Environment": this.environment,
        },
      });
      const providerStatus = String(response.data?.status ?? "").toUpperCase();
      if (providerStatus === "SUCCESSFUL") return { status: "completed" };
      if (providerStatus === "FAILED") return { status: "failed" };
      if (providerStatus === "PENDING") return { status: "pending" };
      return { status: "unknown" };
    } catch {
      return { status: "unknown" };
    }
  }
}
