import { getSlaDeadline, getTransactionSlaMs } from "../../src/queue/transactionSla";
import { RetryDeadlineExceededError, withRetry } from "../../src/services/retry";

describe("transaction SLA", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.TRANSACTION_SLA_MS;
    delete process.env.MTN_TRANSACTION_SLA_MS;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("prefers the provider SLA, then the global one, then one hour", () => {
    expect(getTransactionSlaMs("mtn")).toBe(3_600_000);
    process.env.TRANSACTION_SLA_MS = "5000";
    expect(getTransactionSlaMs("mtn")).toBe(5000);
    process.env.MTN_TRANSACTION_SLA_MS = "2000";
    expect(getTransactionSlaMs("mtn")).toBe(2000);
    expect(getTransactionSlaMs("airtel")).toBe(5000);
  });

  it("ignores invalid values", () => {
    process.env.TRANSACTION_SLA_MS = "soon";
    process.env.MTN_TRANSACTION_SLA_MS = "-1";
    expect(getTransactionSlaMs("mtn")).toBe(3_600_000);
  });

  it("measures the deadline from creation time", () => {
    process.env.TRANSACTION_SLA_MS = "60000";
    expect(getSlaDeadline("2026-01-01T00:00:00Z", "mtn")).toEqual(
      new Date("2026-01-01T00:01:00Z"),
    );
  });

  it("has no deadline when disabled or when creation time is unknown", () => {
    expect(getSlaDeadline(undefined, "mtn")).toBeUndefined();
    process.env.TRANSACTION_SLA_MS = "0";
    expect(getSlaDeadline(new Date(), "mtn")).toBeUndefined();
  });
});

describe("withRetry deadline", () => {
  it("does not schedule a retry that would land past the deadline", async () => {
    const fn = jest.fn().mockRejectedValue(new Error("ETIMEDOUT"));
    const onRetry = jest.fn();

    const result = withRetry(fn, {
      maxAttempts: 5,
      baseDelayMs: 60_000,
      deadline: new Date(Date.now() + 1000),
      onRetry,
    });

    await expect(result).rejects.toBeInstanceOf(RetryDeadlineExceededError);
    await expect(result).rejects.toThrow("ETIMEDOUT");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("retries normally inside the deadline", async () => {
    const fn = jest
      .fn()
      .mockRejectedValueOnce(new Error("ETIMEDOUT"))
      .mockResolvedValue("ok");

    await expect(
      withRetry(fn, {
        maxAttempts: 2,
        baseDelayMs: 0,
        deadline: new Date(Date.now() + 60_000),
      }),
    ).resolves.toBe("ok");
  });

  it("keeps the original error for permanent failures", async () => {
    await expect(
      withRetry(() => Promise.reject(new Error("Insufficient funds")), {
        maxAttempts: 3,
        baseDelayMs: 0,
        deadline: new Date(0),
      }),
    ).rejects.toThrow(/^Insufficient funds$/);
  });
});
