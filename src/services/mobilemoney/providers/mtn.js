"use strict";
// Compiled mirror of ./mtn.ts — keep the two files behaviorally consistent.
// Heavy helpers (logger/masking) live in TypeScript-only modules and are
// intentionally not required here; Redis is resolved lazily so the artifact
// still loads when the compiled config module is absent.
Object.defineProperty(exports, "__esModule", { value: true });
exports.MTNProvider = void 0;
const axios_1 = require("axios");
const crypto_1 = require("crypto");

/**
 * Access tokens are cached for slightly less than MTN's 3600s validity window
 * so a cached token is always replaced before it expires (Issue #1050).
 */
const MTN_TOKEN_CACHE_TTL_SECONDS = 3300;

function loadRedisClient() {
  try {
    const mod = require("../../../config/redis");
    return (mod && mod.redisClient) || null;
  } catch (_a) {
    return null;
  }
}

function isAuthRejection(error) {
  const status = error && error.response && error.response.status;
  return status === 401 || status === 403;
}

class MTNProvider {
  constructor() {
    this.cachedToken = null;
    this.cachedTokenExpiresAt = 0;
    this.tokenFetchInFlight = null;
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
  }
  get tokenCacheKey() {
    return `mtn:access-token:${this.environment}`;
  }
  /** Fetch a brand-new access token from MTN (no cache reads or writes). */
  async fetchAccessTokenFromMtn() {
    const response = await axios_1.default.post(
      `${this.baseUrl}/collection/token/`,
      undefined,
      {
        headers: {
          Authorization:
            "Basic " +
            Buffer.from(`${this.apiKey}:${this.apiSecret}`).toString("base64"),
          "Ocp-Apim-Subscription-Key": this.subscriptionKey,
        },
      },
    );
    const token = response.data?.access_token;
    if (!token || typeof token !== "string") {
      throw new Error("MTN token response did not include access_token");
    }
    return token;
  }
  /** Read a cached token from the instance memory, then Redis. */
  async readCachedToken() {
    if (this.cachedToken && Date.now() < this.cachedTokenExpiresAt) {
      return this.cachedToken;
    }
    try {
      const redisClient = loadRedisClient();
      if (redisClient && redisClient.isOpen) {
        const cached = await redisClient.get(this.tokenCacheKey);
        if (cached) {
          this.cachedToken = cached;
          this.cachedTokenExpiresAt =
            Date.now() + MTN_TOKEN_CACHE_TTL_SECONDS * 1000;
          return cached;
        }
      }
    } catch (_a) {
      // A cache problem must never fail a payment; fall through to a fetch.
    }
    return null;
  }
  /** Persist a token in instance memory and (best-effort) in Redis. */
  async storeCachedToken(token) {
    this.cachedToken = token;
    this.cachedTokenExpiresAt = Date.now() + MTN_TOKEN_CACHE_TTL_SECONDS * 1000;
    try {
      const redisClient = loadRedisClient();
      if (redisClient && redisClient.isOpen) {
        await redisClient.setEx(
          this.tokenCacheKey,
          MTN_TOKEN_CACHE_TTL_SECONDS,
          token,
        );
      }
    } catch (_a) {
      // Best-effort only.
    }
  }
  /** Drop the cached token (best-effort) after credentials were rejected. */
  async clearCachedToken() {
    this.cachedToken = null;
    this.cachedTokenExpiresAt = 0;
    try {
      const redisClient = loadRedisClient();
      if (redisClient && redisClient.isOpen) {
        await redisClient.del(this.tokenCacheKey);
      }
    } catch (_a) {
      // Best-effort only.
    }
  }
  async fetchAndCacheToken(fresh) {
    try {
      const token = await this.fetchAccessTokenFromMtn();
      if (!fresh) {
        await this.storeCachedToken(token);
      }
      return token;
    } catch (error) {
      if (isAuthRejection(error)) {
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
  async getAccessToken(options = {}) {
    const fresh = options.fresh === true;
    if (!fresh) {
      const cached = await this.readCachedToken();
      if (cached) {
        return cached;
      }
      if (this.tokenFetchInFlight) {
        return this.tokenFetchInFlight;
      }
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
  async checkAuth() {
    try {
      // Always request a fresh token: the watchdog must observe revoked
      // credentials, so this probe bypasses and does not populate the cache.
      const token = await this.getAccessToken({ fresh: true });
      return { success: Boolean(token) };
    } catch (error) {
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
      const response = await axios_1.default.get(
        `${this.baseUrl}/disbursement/v1_0/account/balance`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "Ocp-Apim-Subscription-Key": this.subscriptionKey,
            "X-Target-Environment": this.environment,
          },
        },
      );
      // Preserve the provider's value verbatim: MTN returns the balance as a
      // string, and converting it through parseFloat silently loses precision
      // on large amounts (Issue #1051). Numbers are kept as-is.
      const availableRaw =
        response.data.availableBalance ?? response.data.balance;
      let availableBalance;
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
    } catch (error) {
      return { success: false, error };
    }
  }
  async requestPayment(phoneNumber, amount, requestId, currency) {
    const startTime = Date.now();
    try {
      const response = await axios_1.default.post(
        `${this.baseUrl}/collection/v1_0/requesttopay`,
        {
          amount,
          // Merchant-requested currency when provided; EUR remains the
          // backward-compatible default (Issue #1049).
          currency: currency || "EUR",
          externalId: (0, crypto_1.randomUUID)(),
          payer: { partyIdType: "MSISDN", partyId: phoneNumber },
          payerMessage: "Payment for Stellar deposit",
          payeeNote: "Deposit",
        },
        {
          headers: {
            "Ocp-Apim-Subscription-Key": this.subscriptionKey,
            "X-Target-Environment": this.environment,
          },
        },
      );
      const duration = Date.now() - startTime;
      return {
        success: true,
        data: response.data,
        providerResponseTimeMs: duration,
      };
    } catch (error) {
      const duration = Date.now() - startTime;
      return {
        success: false,
        error,
        providerResponseTimeMs: duration,
      };
    }
  }
  async sendPayout(phoneNumber, amount) {
    const startTime = Date.now();
    try {
      const token = await this.getAccessToken();
      const payoutReference = `PAYOUT-${(0, crypto_1.randomUUID)()}`;
      // MTN disbursement single payout API endpoint
      const response = await axios_1.default.post(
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
        },
      );
      const duration = Date.now() - startTime;
      const status = String(response.data?.status ?? "").toUpperCase();
      // Map provider statuses to success/failure
      // MTN disbursement responses include: PENDING, ACCEPTED, FAILED, etc.
      // We only consider SUCCESSFUL or ACCEPTED as success
      const success =
        status === "SUCCESSFUL" ||
        status === "ACCEPTED" ||
        status === "PENDING";
      if (success) {
        return {
          success,
          data: {
            status,
            transactionId: response.data?.financialTransactionId,
            providerReference: payoutReference,
          },
        };
      }
      return {
        success,
        data: {
          status,
          transactionId: response.data?.financialTransactionId,
          providerReference: payoutReference,
        },
      };
    } catch (error) {
      return { success: false, error };
    }
  }
  async getTransactionStatus(referenceId) {
    try {
      const token = await this.getAccessToken();
      const response = await axios_1.default.get(
        `${this.baseUrl}/collection/v1_0/requesttopay/${encodeURIComponent(referenceId)}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "Ocp-Apim-Subscription-Key": this.subscriptionKey,
            "X-Target-Environment": this.environment,
          },
        },
      );
      const providerStatus = String(response.data?.status ?? "").toUpperCase();
      if (providerStatus === "SUCCESSFUL") return { status: "completed" };
      if (providerStatus === "FAILED") return { status: "failed" };
      if (providerStatus === "PENDING") return { status: "pending" };
      return { status: "unknown" };
    } catch (_a) {
      return { status: "unknown" };
    }
  }
}
exports.MTNProvider = MTNProvider;
