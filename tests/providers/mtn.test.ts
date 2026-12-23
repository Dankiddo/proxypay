import axios from "axios";
import { MTNProvider } from "../../src/services/mobilemoney/providers/mtn";

// Mock axios
jest.mock("axios");
const mockedAxios = axios as jest.Mocked<typeof axios>;

// Mock the Redis config the same way other suites do, so the MTN token cache
// never depends on a live connection (Issue #1050).
jest.mock("../../src/config/redis", () => ({
  redisClient: {
    isOpen: false,
    get: jest.fn(),
    setEx: jest.fn(),
    del: jest.fn(),
  },
}));

// Mock environment variables
const originalEnv = process.env;

describe("MTNProvider", () => {
  let provider: MTNProvider;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();

    // Set up environment variables
    process.env = {
      ...originalEnv,
      MTN_API_KEY: "test-api-key",
      MTN_API_SECRET: "test-api-secret",
      MTN_SUBSCRIPTION_KEY: "test-subscription-key",
    };

    provider = new MTNProvider();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe("Constructor", () => {
    it("should initialize with environment variables", () => {
      expect(provider).toBeInstanceOf(MTNProvider);
    });

    it("should handle missing environment variables", () => {
      process.env = {
        ...originalEnv,
        MTN_API_KEY: "",
        MTN_API_SECRET: "",
        MTN_SUBSCRIPTION_KEY: "",
      };

      const providerWithoutEnv = new MTNProvider();
      expect(providerWithoutEnv).toBeInstanceOf(MTNProvider);
    });

    it("defaults to the sandbox host when no environment is configured", () => {
      delete process.env.MTN_TARGET_ENVIRONMENT;
      delete process.env.MTN_BASE_URL;
      process.env.NODE_ENV = "test";

      const sandboxProvider = new MTNProvider();

      expect((sandboxProvider as any).baseUrl).toBe(
        "https://sandbox.momodeveloper.mtn.com",
      );
      expect((sandboxProvider as any).environment).toBe("sandbox");
    });

    it("never defaults a production deployment to the sandbox host", () => {
      delete process.env.MTN_TARGET_ENVIRONMENT;
      delete process.env.MTN_BASE_URL;
      process.env.NODE_ENV = "production";

      const productionProvider = new MTNProvider();

      expect((productionProvider as any).baseUrl).toBe(
        "https://momodeveloper.mtn.com",
      );
      expect((productionProvider as any).environment).toBe("production");
    });

    it("honours MTN_TARGET_ENVIRONMENT and MTN_BASE_URL when provided", () => {
      process.env.MTN_TARGET_ENVIRONMENT = "mtnuganda";
      process.env.MTN_BASE_URL = "https://proxy.example.com";

      const providerWithEnv = new MTNProvider();

      expect((providerWithEnv as any).baseUrl).toBe(
        "https://proxy.example.com",
      );
      expect((providerWithEnv as any).environment).toBe("mtnuganda");
    });
  });

  describe("requestPayment", () => {
    const phoneNumber = "+256123456789";
    const amount = "1000";

    it("should request payment successfully", async () => {
      const mockResponse = {
        data: {
          referenceId: "test-reference-id",
          status: "PENDING",
        },
      };

      mockedAxios.post.mockResolvedValue(mockResponse);

      const result = await provider.requestPayment(phoneNumber, amount);

      expect(mockedAxios.post).toHaveBeenCalledWith(
        "https://sandbox.momodeveloper.mtn.com/collection/v1_0/requesttopay",
        {
          amount,
          currency: "EUR",
          externalId: expect.any(String),
          payer: { partyIdType: "MSISDN", partyId: phoneNumber },
          payerMessage: "Payment for Stellar deposit",
          payeeNote: "Deposit",
        },
        {
          headers: {
            "Ocp-Apim-Subscription-Key": "test-subscription-key",
            "X-Target-Environment": "sandbox",
          },
        },
      );

      expect(result).toEqual({
        success: true,
        data: mockResponse.data,
        providerResponseTimeMs: expect.any(Number),
      });
    });

    it("should handle failed payment request", async () => {
      const mockError = {
        response: {
          data: {
            code: "INSUFFICIENT_FUNDS",
            message: "Insufficient funds in account",
          },
          status: 400,
        },
      };

      mockedAxios.post.mockRejectedValue(mockError);

      const result = await provider.requestPayment(phoneNumber, amount);

      expect(result).toEqual({
        success: false,
        error: mockError,
        providerResponseTimeMs: expect.any(Number),
      });
    });

    it("should handle timeout error", async () => {
      const timeoutError = new Error("Request timeout");
      timeoutError.name = "TimeoutError";

      mockedAxios.post.mockRejectedValue(timeoutError);

      const result = await provider.requestPayment(phoneNumber, amount);

      expect(result).toEqual({
        success: false,
        error: timeoutError,
        providerResponseTimeMs: expect.any(Number),
      });
    });

    it("should handle invalid credentials error", async () => {
      const authError = {
        response: {
          data: {
            code: "UNAUTHORIZED",
            message: "Invalid API credentials",
          },
          status: 401,
        },
      };

      mockedAxios.post.mockRejectedValue(authError);

      const result = await provider.requestPayment(phoneNumber, amount);

      expect(result).toEqual({
        success: false,
        error: authError,
        providerResponseTimeMs: expect.any(Number),
      });
    });

    it("should handle network error", async () => {
      const networkError = new Error("Network error");
      networkError.name = "NetworkError";

      mockedAxios.post.mockRejectedValue(networkError);

      const result = await provider.requestPayment(phoneNumber, amount);

      expect(result).toEqual({
        success: false,
        error: networkError,
        providerResponseTimeMs: expect.any(Number),
      });
    });

    it("should handle server error (500)", async () => {
      const serverError = {
        response: {
          data: {
            code: "INTERNAL_SERVER_ERROR",
            message: "Internal server error",
          },
          status: 500,
        },
      };

      mockedAxios.post.mockRejectedValue(serverError);

      const result = await provider.requestPayment(phoneNumber, amount);

      expect(result).toEqual({
        success: false,
        error: serverError,
        providerResponseTimeMs: expect.any(Number),
      });
    });

    it("should handle rate limit error", async () => {
      const rateLimitError = {
        response: {
          data: {
            code: "RATE_LIMIT_EXCEEDED",
            message: "Too many requests",
          },
          status: 429,
        },
      };

      mockedAxios.post.mockRejectedValue(rateLimitError);

      const result = await provider.requestPayment(phoneNumber, amount);

      expect(result).toEqual({
        success: false,
        error: rateLimitError,
        providerResponseTimeMs: expect.any(Number),
      });
    });

    it("should generate unique externalId for each request", async () => {
      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      await provider.requestPayment(phoneNumber, amount);
      const firstCall = mockedAxios.post.mock.calls[0];
      const firstPayload = firstCall[1] as { externalId: string };

      await provider.requestPayment(phoneNumber, amount);
      const secondCall = mockedAxios.post.mock.calls[1];
      const secondPayload = secondCall[1] as { externalId: string };

      expect(firstPayload.externalId).not.toBe(secondPayload.externalId);
    });

    it("should handle invalid phone number format", async () => {
      const invalidPhone = "invalid-phone";
      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      const result = await provider.requestPayment(invalidPhone, amount);

      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          payer: { partyIdType: "MSISDN", partyId: invalidPhone },
        }),
        expect.any(Object),
      );
      expect(result.success).toBe(true);
    });

    it("should handle zero amount", async () => {
      const zeroAmount = "0";
      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      const result = await provider.requestPayment(phoneNumber, zeroAmount);

      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          amount: zeroAmount,
        }),
        expect.any(Object),
      );
      expect(result.success).toBe(true);
    });

    it("should use the currency passed by the caller when provided", async () => {
      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      await provider.requestPayment(phoneNumber, amount, undefined, "UGX");

      const call = mockedAxios.post.mock.calls[0];
      expect(call[1]).toEqual(
        expect.objectContaining({ amount, currency: "UGX" }),
      );
    });

    it("should default the currency to EUR when omitted", async () => {
      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      await provider.requestPayment(phoneNumber, amount);

      const call = mockedAxios.post.mock.calls[0];
      expect(call[1]).toEqual(
        expect.objectContaining({ amount, currency: "EUR" }),
      );
    });
  });

  describe("getOperationalBalance", () => {
    it("preserves a string balance verbatim without parseFloat precision loss", async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: "token" },
      });
      mockedAxios.get.mockResolvedValue({
        data: {
          availableBalance: "9007199254740993.25",
          currency: "XAF",
        },
      });

      const result = await provider.getOperationalBalance();

      expect(result.success).toBe(true);
      expect(result.data?.availableBalance).toBe("9007199254740993.25");
      expect(result.data?.currency).toBe("XAF");
    });

    it("keeps a numeric balance as a number", async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: "token" },
      });
      mockedAxios.get.mockResolvedValue({
        data: { availableBalance: 1234.5, currency: "EUR" },
      });

      const result = await provider.getOperationalBalance();

      expect(result.success).toBe(true);
      expect(result.data?.availableBalance).toBe(1234.5);
      expect(result.data?.currency).toBe("EUR");
    });

    it("rejects genuinely unusable balance responses", async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: "token" },
      });
      mockedAxios.get.mockResolvedValue({ data: { availableBalance: "" } });

      const emptyStringResult = await provider.getOperationalBalance();
      expect(emptyStringResult.success).toBe(false);

      mockedAxios.get.mockResolvedValue({ data: {} });

      const missingResult = await provider.getOperationalBalance();
      expect(missingResult.success).toBe(false);

      mockedAxios.get.mockResolvedValue({
        data: { availableBalance: Number.NaN },
      });

      const nanResult = await provider.getOperationalBalance();
      expect(nanResult.success).toBe(false);
    });
  });

  describe("sendPayout", () => {
    const phoneNumber = "+256123456789";
    const amount = "1000";

    it("should send payout with SUCCESSFUL status", async () => {
      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return {
            data: {
              status: "SUCCESSFUL",
              financialTransactionId: "txn-123",
            },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await provider.sendPayout(phoneNumber, amount);

      expect(result.success).toBe(true);
      expect(result.data).toEqual({
        status: "SUCCESSFUL",
        transactionId: "txn-123",
        providerReference: expect.any(String),
      });
      // Verify that the disbursement endpoint was called with proper auth
      const disbursementCalls = mockedAxios.post.mock.calls.filter((call) =>
        String(call[0]).includes("/disbursement/v1_0/transfer"),
      );
      expect(disbursementCalls.length).toBeGreaterThan(0);
      const lastCall = disbursementCalls[disbursementCalls.length - 1];
      expect(lastCall[2]).toEqual(
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer token",
            "Ocp-Apim-Subscription-Key": "test-subscription-key",
            "X-Target-Environment": "sandbox",
            "Content-Type": "application/json",
          }),
        }),
      );
    });

    it("should send payout with ACCEPTED status (pending success)", async () => {
      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return {
            data: {
              status: "ACCEPTED",
              financialTransactionId: "txn-456",
            },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await provider.sendPayout(phoneNumber, amount);

      expect(result.success).toBe(true);
      expect(result.data?.status).toBe("ACCEPTED");
    });

    it("should send payout with PENDING status (still success)", async () => {
      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return {
            data: {
              status: "PENDING",
              financialTransactionId: "txn-789",
            },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await provider.sendPayout(phoneNumber, amount);

      expect(result.success).toBe(true);
      expect(result.data?.status).toBe("PENDING");
    });

    it("should NOT treat FAILED status as success", async () => {
      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return {
            data: {
              status: "FAILED",
              errorReason: "insufficient_funds",
            },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await provider.sendPayout(phoneNumber, amount);

      expect(result.success).toBe(false);
      // No error field is set when the API returns a non-success status
      // Only success: false is returned
    });

    it("should NOT treat REJECTED status as success", async () => {
      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return {
            data: {
              status: "REJECTED",
              errorReason: "invalid_recipient",
            },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await provider.sendPayout(phoneNumber, amount);

      expect(result.success).toBe(false);
      // No error field is set when the API returns a non-success status
      // Only success: false is returned
    });

    it("should handle API request failure", async () => {
      const apiError = {
        response: {
          data: { message: "Invalid request" },
          status: 400,
        },
      };

      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          throw apiError;
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await provider.sendPayout(phoneNumber, amount);

      expect(result.success).toBe(false);
      expect(result.error).toEqual(apiError);
    });

    it("should handle authentication failure", async () => {
      const authError = { response: { status: 401 } };

      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          throw authError;
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await provider.sendPayout(phoneNumber, amount);

      expect(result.success).toBe(false);
      expect(result.error).toEqual(authError);
    });

    it("should include proper headers in disbursement request", async () => {
      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "test-token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return { data: { status: "SUCCESSFUL", financialTransactionId: "txn" } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      await provider.sendPayout(phoneNumber, amount);

      const disbursementCall = mockedAxios.post.mock.calls.find((call) =>
        String(call[0]).includes("/disbursement/v1_0/transfer"),
      );

      expect(disbursementCall).toBeDefined();
      expect(disbursementCall![2]).toEqual({
        headers: {
          Authorization: "Bearer test-token",
          "Ocp-Apim-Subscription-Key": "test-subscription-key",
          "X-Target-Environment": "sandbox",
          "Content-Type": "application/json",
        },
      });
    });

    it("should use unique reference for each payout", async () => {
      const callsTracked: string[] = [];

      mockedAxios.post.mockImplementation(async (url: string, body?: any) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          const externalId = body?.externalId;
          callsTracked.push(externalId);
          return {
            data: { status: "SUCCESSFUL", financialTransactionId: "txn" },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      await provider.sendPayout(phoneNumber, amount);
      await provider.sendPayout(phoneNumber, amount);

      expect(callsTracked.length).toBe(2);
      expect(callsTracked[0]).not.toBe(callsTracked[1]);
    });

    it("should handle empty status response", async () => {
      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return { data: { status: "" } }; // Empty status
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await provider.sendPayout(phoneNumber, amount);

      expect(result.success).toBe(false);
    });
  });

  describe("Authentication Flow", () => {
    it("should use correct API headers for authentication", async () => {
      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      await provider.requestPayment("+256123456789", "1000");

      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Object),
        {
          headers: {
            "Ocp-Apim-Subscription-Key": "test-subscription-key",
            "X-Target-Environment": "sandbox",
          },
        },
      );
    });

    it("sends X-Target-Environment resolved from MTN_TARGET_ENVIRONMENT", async () => {
      process.env.MTN_TARGET_ENVIRONMENT = "mtnuganda";

      const envProvider = new MTNProvider();
      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      await envProvider.requestPayment("+256123456789", "1000");

      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Object),
        {
          headers: {
            "Ocp-Apim-Subscription-Key": "test-subscription-key",
            "X-Target-Environment": "mtnuganda",
          },
        },
      );
    });

    it("should handle missing subscription key", async () => {
      process.env = {
        ...originalEnv,
        MTN_API_KEY: "test-api-key",
        MTN_API_SECRET: "test-api-secret",
        MTN_SUBSCRIPTION_KEY: "", // Empty subscription key
      };

      const providerWithoutSubKey = new MTNProvider();
      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      await providerWithoutSubKey.requestPayment("+256123456789", "1000");

      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Object),
        {
          headers: {
            "Ocp-Apim-Subscription-Key": "",
            "X-Target-Environment": "sandbox",
          },
        },
      );
    });
  });

  describe("checkAuth", () => {
    it("reports success when a fresh access token can be obtained", async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: "fresh-token", expires_in: 3600 },
      });

      const result = await provider.checkAuth();

      expect(result).toEqual({ success: true });
    });

    it("flags 401/403 responses as invalid credentials", async () => {
      mockedAxios.post.mockRejectedValue({
        response: { status: 401 },
      });

      const result = await provider.checkAuth();

      expect(result.success).toBe(false);
      expect(result.invalidCredentials).toBe(true);
    });

    it("does not flag network/5xx errors as invalid credentials", async () => {
      mockedAxios.post.mockRejectedValue(new Error("Network error"));

      const networkResult = await provider.checkAuth();
      expect(networkResult.success).toBe(false);
      expect(networkResult.invalidCredentials).toBe(false);

      mockedAxios.post.mockRejectedValue({
        response: { status: 500 },
      });

      const serverResult = await provider.checkAuth();
      expect(serverResult.success).toBe(false);
      expect(serverResult.invalidCredentials).toBe(false);
    });

    it("always fetches a fresh token instead of reusing a cached one", async () => {
      const tokenCalls = () =>
        mockedAxios.post.mock.calls.filter((call) =>
          String(call[0]).includes("/collection/token/"),
        );

      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: `token-${tokenCalls().length}` } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return { data: { status: "SUCCESSFUL" } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      // First payout caches the token on this provider instance.
      await provider.sendPayout("+256123456789", "1000");
      expect(tokenCalls().length).toBe(1);

      // The watchdog probe must still observe the live token endpoint.
      const auth = await provider.checkAuth();
      expect(auth).toEqual({ success: true });
      expect(tokenCalls().length).toBe(2);
    });
  });

  describe("Token caching", () => {
    it("reuses the cached token for repeated calls within one provider instance", async () => {
      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "cached-token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return {
            data: { status: "SUCCESSFUL", financialTransactionId: "txn" },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      await provider.sendPayout("+256123456789", "1000");
      await provider.sendPayout("+256123456789", "2000");

      const tokenCalls = mockedAxios.post.mock.calls.filter((call) =>
        String(call[0]).includes("/collection/token/"),
      );
      const payoutCalls = mockedAxios.post.mock.calls.filter((call) =>
        String(call[0]).includes("/disbursement/v1_0/transfer"),
      );

      expect(tokenCalls.length).toBe(1);
      expect(payoutCalls.length).toBe(2);
      for (const call of payoutCalls) {
        expect(call[2]).toEqual(
          expect.objectContaining({
            headers: expect.objectContaining({
              Authorization: "Bearer cached-token",
            }),
          }),
        );
      }
    });

    it("shares a single in-flight token fetch across concurrent callers", async () => {
      let tokenFetches = 0;
      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          tokenFetches += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { data: { access_token: "shared-token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return { data: { status: "SUCCESSFUL" } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      await Promise.all([
        provider.sendPayout("+256123456789", "1000"),
        provider.sendPayout("+256123456789", "2000"),
      ]);

      expect(tokenFetches).toBe(1);
    });

    it("does not cache a token from a failed fetch", async () => {
      const authError = { response: { status: 401 } };

      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          throw authError;
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const failedResult = await provider.sendPayout("+256123456789", "1000");
      expect(failedResult.success).toBe(false);

      mockedAxios.post.mockImplementation(async (url: string) => {
        if (String(url).includes("/collection/token/")) {
          return { data: { access_token: "recovered-token" } };
        }
        if (String(url).includes("/disbursement/v1_0/transfer")) {
          return { data: { status: "SUCCESSFUL" } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const recoveredResult = await provider.sendPayout("+256123456789", "1000");
      expect(recoveredResult.success).toBe(true);

      const tokenCalls = mockedAxios.post.mock.calls.filter((call) =>
        String(call[0]).includes("/collection/token/"),
      );
      expect(tokenCalls.length).toBe(2);
    });
  });

  describe("Status Check", () => {
    it("should handle successful status check through requestPayment response", async () => {
      const mockResponse = {
        data: {
          referenceId: "test-reference-id",
          status: "SUCCESSFUL",
        },
      };

      mockedAxios.post.mockResolvedValue(mockResponse);

      const result = await provider.requestPayment("+256123456789", "1000");

      expect(result.success).toBe(true);
      expect(result.data.status).toBe("SUCCESSFUL");
    });

    it("should handle pending status", async () => {
      const mockResponse = {
        data: {
          referenceId: "test-reference-id",
          status: "PENDING",
        },
      };

      mockedAxios.post.mockResolvedValue(mockResponse);

      const result = await provider.requestPayment("+256123456789", "1000");

      expect(result.success).toBe(true);
      expect(result.data.status).toBe("PENDING");
    });

    it("should handle failed status", async () => {
      const mockResponse = {
        data: {
          referenceId: "test-reference-id",
          status: "FAILED",
        },
      };

      mockedAxios.post.mockResolvedValue(mockResponse);

      const result = await provider.requestPayment("+256123456789", "1000");

      expect(result.success).toBe(true);
      expect(result.data.status).toBe("FAILED");
    });
  });

  describe("Edge Cases", () => {
    it("should handle extremely large amounts", async () => {
      const largeAmount = "999999999999";
      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      const result = await provider.requestPayment(
        "+256123456789",
        largeAmount,
      );

      expect(result.success).toBe(true);
      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          amount: largeAmount,
        }),
        expect.any(Object),
      );
    });

    it("should handle international phone numbers", async () => {
      const internationalNumbers = [
        "+256123456789", // Uganda
        "+233123456789", // Ghana
        "+234123456789", // Nigeria
        "+254123456789", // Kenya
      ];

      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      for (const phone of internationalNumbers) {
        const result = await provider.requestPayment(phone, "1000");
        expect(result.success).toBe(true);
      }
    });

    it("should handle special characters in amount", async () => {
      const specialAmount = "1000.50";
      const mockResponse = { data: { referenceId: "test-ref" } };
      mockedAxios.post.mockResolvedValue(mockResponse);

      const result = await provider.requestPayment(
        "+256123456789",
        specialAmount,
      );

      expect(result.success).toBe(true);
      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          amount: specialAmount,
        }),
        expect.any(Object),
      );
    });
  });

  describe("Error Handling", () => {
    it("should handle malformed API response", async () => {
      const malformedResponse = {
        data: null, // Malformed response
      };

      mockedAxios.post.mockResolvedValue(malformedResponse);

      const result = await provider.requestPayment("+256123456789", "1000");

      expect(result).toEqual({
        success: true,
        data: null,
        providerResponseTimeMs: expect.any(Number),
      });
    });

    it("should handle empty API response", async () => {
      const emptyResponse = {};

      mockedAxios.post.mockResolvedValue(emptyResponse);

      const result = await provider.requestPayment("+256123456789", "1000");

      expect(result).toEqual({
        success: true,
        data: undefined,
        providerResponseTimeMs: expect.any(Number),
      });
    });

    it("should handle axios request cancellation", async () => {
      const cancelError = new Error("Request canceled");
      cancelError.name = "Cancel";

      mockedAxios.post.mockRejectedValue(cancelError);

      const result = await provider.requestPayment("+256123456789", "1000");

      expect(result).toEqual({
        success: false,
        error: cancelError,
        providerResponseTimeMs: expect.any(Number),
      });
    });
  });
});
