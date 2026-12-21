import { executeWithCircuitBreaker } from "../../utils/circuitBreaker";
import {
  providerFailoverAlerts,
  providerFailoverTotal,
  transactionErrorsTotal,
  transactionTotal,
} from "../../utils/metrics";
import logger from "../../utils/logger";
import { enqueueProviderCall } from "./providerThrottle";
import {
  markProviderDegraded,
  markProviderHealthy,
  ProviderName,
} from "./providers/healthCheck";

export type ProviderTransactionStatus =
  | "completed"
  | "failed"
  | "pending"
  | "unknown";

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

export interface MobileMoneyProvider {
  requestPayment(
    phoneNumber: string,
    amount: string,
    requestId?: string,
    currency?: string,
  ): Promise<{ success: boolean; data?: unknown; error?: unknown }>;
  sendPayout(
    phoneNumber: string,
    amount: string,
    requestId?: string,
  ): Promise<{ success: boolean; data?: unknown; error?: unknown }>;
  sendBatchPayout?(
    provider: string,
    items: BatchPayoutItem[],
  ): Promise<{
    success: boolean;
    results: BatchPayoutResult[];
    error?: unknown;
  }>;
  getTransactionStatus(
    referenceId: string,
  ): Promise<{ status: ProviderTransactionStatus }>;
}

// The source TypeScript implementation is currently unavailable in this clone,
// but the compiled CommonJS artifact is committed and used throughout the app.
// Re-export it here so TypeScript consumers can continue importing the module.
 
const { MobileMoneyService: BaseMobileMoneyService } = require("./mobileMoneyService_impl.js");

const THROTTLED_PROVIDERS = new Set(["mtn", "airtel"]);

/** Providers the health failover overrides know about. */
const HEALTH_TRACKED_PROVIDERS = new Set<string>(["mtn", "airtel", "orange"]);

class ThrottledMobileMoneyService extends BaseMobileMoneyService {
  private readonly hasInjectedProviders: boolean;

  constructor(providers?: Map<string, MobileMoneyProvider>) {
    super(providers);
    this.hasInjectedProviders = Boolean(providers);
  }

  private shouldThrottle(provider: string): boolean {
    return (
      !this.hasInjectedProviders &&
      process.env.NODE_ENV !== "test" &&
      THROTTLED_PROVIDERS.has(provider.toLowerCase())
    );
  }

  /**
   * Issue #1055 — immediate failover. Every provider interaction reports its
   * outcome to the health layer: failures mark the provider degraded for
   * routing right away instead of waiting for the next scheduled health
   * check, and successes clear a previously applied override.
   */
  private async trackProviderHealth<T extends { success?: boolean }>(
    provider: string,
    operation: string,
    call: () => Promise<T>,
  ): Promise<T> {
    const normalized = provider.toLowerCase();
    if (!HEALTH_TRACKED_PROVIDERS.has(normalized)) {
      return call();
    }

    try {
      const result = await call();
      if (result && result.success === false) {
        await markProviderDegraded(
          normalized as ProviderName,
          `${operation} failed`,
        );
      } else {
        await markProviderHealthy(normalized as ProviderName);
      }
      return result;
    } catch (error) {
      await markProviderDegraded(
        normalized as ProviderName,
        error instanceof Error ? error.message : `${operation} failed`,
      );
      throw error;
    }
  }

  initiatePayment(
    provider: string,
    phoneNumber: string,
    amount: string,
    currency?: string,
  ) {
    if (!this.shouldThrottle(provider)) {
      return this.trackProviderHealth(provider, "payment", () =>
        super.initiatePayment(provider, phoneNumber, amount, currency),
      );
    }
    return this.trackProviderHealth(provider, "payment", () =>
      enqueueProviderCall({
        operation: "payment",
        provider,
        phoneNumber,
        amount,
        currency,
      }),
    );
  }

  sendPayout(provider: string, phoneNumber: string, amount: string) {
    if (!this.shouldThrottle(provider)) {
      return this.trackProviderHealth(provider, "payout", () =>
        super.sendPayout(provider, phoneNumber, amount),
      );
    }
    return this.trackProviderHealth(provider, "payout", () =>
      enqueueProviderCall({ operation: "payout", provider, phoneNumber, amount }),
    );
  }

  sendBatchPayout(provider: string, items: BatchPayoutItem[]) {
    if (!this.shouldThrottle(provider)) {
      return this.trackProviderHealth(provider, "batch payout", () =>
        super.sendBatchPayout(provider, items),
      );
    }
    return this.trackProviderHealth(provider, "batch payout", () =>
      enqueueProviderCall({ operation: "batchPayout", provider, items }),
    );
  }
}

export { ThrottledMobileMoneyService as MobileMoneyService };
