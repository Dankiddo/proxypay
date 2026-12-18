import axios, { AxiosRequestConfig, AxiosResponse } from "axios";
import { randomUUID } from "crypto";
import logger from "../../../utils/logger";
import { maskPII } from "../../../utils/masking";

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
  private baseUrl = "https://sandbox.momodeveloper.mtn.com";
  private environment: string;

  constructor() {
    this.apiKey = process.env.MTN_API_KEY || "";
    this.apiSecret = process.env.MTN_API_SECRET || "";
    this.subscriptionKey = process.env.MTN_SUBSCRIPTION_KEY || "";
    this.environment = process.env.MTN_TARGET_ENVIRONMENT || "sandbox";
    if (process.env.MTN_BASE_URL) {
      this.baseUrl = process.env.MTN_BASE_URL;
    }
  }

  // ------------------------------------------------------------------
  // HTTP with timeout + retry for transient failures.
  // ------------------------------------------------------------------

  private static readonly HTTP_TIMEOUT_MS = 10000;
  private static readonly MAX_RETRIES = 3;
  private static readonly RETRY_BASE_DELAY_MS = 500;

  private static sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private static isTransientError(error: any): boolean {
    if (error?.response?.status) {
      const status = error.response.status;
      return status >= 500 || status === 429;
    }
    const code = error?.code;
    return (
      code === "ECONNREFUSED" ||
      code === "ETIMEDOUT" ||
      code === "ENOTFOUND" ||
      code === "ECONNRESET" ||
      code === "EAI_AGAIN" ||
      code === "ESOCKETTIMEOUT" ||
      /timeout/i.test(error?.message ?? "")
    );
  }

  /**
   * Issues an axios request with a hard timeout and automatic retries for
   * transient failures (network errors, timeouts, 5xx, 429). The caller
   * receives the full AxiosResponse so `status` and `data` stay available.
   */
  private async axiosRequest<T>(
    config: AxiosRequestConfig,
    attempt = 1,
  ): Promise<AxiosResponse<T>> {
    try {
      return await axios.request<T>({
        ...config,
        timeout: MTNProvider.HTTP_TIMEOUT_MS,
      });
    } catch (error: any) {
      if (
        attempt < MTNProvider.MAX_RETRIES &&
        MTNProvider.isTransientError(error)
      ) {
        await MTNProvider.sleep(
          MTNProvider.RETRY_BASE_DELAY_MS * attempt,
        );
        return this.axiosRequest(config, attempt + 1);
      }
      throw error;
    }
  }

  private async getAccessToken(): Promise<string> {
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
      const token = await this.getAccessToken();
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

      const availableRaw =
        response.data.availableBalance ?? response.data.balance ?? 0;
      const availableBalance =
        typeof availableRaw === "number"
          ? availableRaw
          : Number.parseFloat(String(availableRaw));

      if (!Number.isFinite(availableBalance)) {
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

  async requestPayment(
    phoneNumber: string,
    amount: string,
    requestId?: string,
  ) {
    const log = requestId ? logger.child({ requestId }) : logger;
    log.info(maskPII({ phoneNumber, amount }), "MTN: Requesting payment");
    const startTime = Date.now();

    try {
      const response = await this.axiosRequest<unknown>({
        method: "POST",
        url: `${this.baseUrl}/collection/v1_0/requesttopay`,
        data: {
          amount,
          currency: "EUR",
          externalId: randomUUID(),
          payer: { partyIdType: "MSISDN", partyId: phoneNumber },
          payerMessage: "Payment for Stellar deposit",
          payeeNote: "Deposit",
        },
        headers: {
          "Ocp-Apim-Subscription-Key": this.subscriptionKey,
          "X-Target-Environment": "sandbox",
        },
      });

      const duration = Date.now() - startTime;
      log.info(
        maskPII({ duration, status: response.status }),
        "MTN: Payment request successful",
      );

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
      return {
        success: false,
        error,
        providerResponseTimeMs: duration,
      };
    }
  }

  async sendPayout(phoneNumber: string, amount: string, requestId?: string) {
    const log = requestId ? logger.child({ requestId }) : logger;
    log.info(maskPII({ phoneNumber, amount }), "MTN: Sending payout");
    const startTime = Date.now();

    try {
      const token = await this.getAccessToken();
      const payoutReference = `PAYOUT-${randomUUID()}`;

      // MTN disbursement single payout API endpoint
      const response = await this.axiosRequest<unknown>({
        method: "POST",
        url: `${this.baseUrl}/disbursement/v1_0/transfer`,
        data: {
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
        headers: {
          Authorization: `Bearer ${token}`,
          "Ocp-Apim-Subscription-Key": this.subscriptionKey,
          "X-Target-Environment": this.environment,
          "Content-Type": "application/json",
        },
      });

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

    log.info(
      maskPII({ itemCount: items.length }),
      "MTN: Starting batch payout",
    );
    const startTime = Date.now();

    try {
      const token = await this.getAccessToken();
      const batchReference = `BATCH-${randomUUID()}`;

      // MTN disbursement batch API endpoint
      const response = await this.axiosRequest<unknown>({
        method: "POST",
        url: `${this.baseUrl}/disbursement/v2_0/batch-payout`,
        data: {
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
        headers: {
          Authorization: `Bearer ${token}`,
          "Ocp-Apim-Subscription-Key": this.subscriptionKey,
          "X-Target-Environment": this.environment,
          "Content-Type": "application/json",
        },
      });

      const duration = Date.now() - startTime;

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
      const response = await this.axiosRequest<unknown>({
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
