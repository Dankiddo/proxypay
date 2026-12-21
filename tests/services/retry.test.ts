import logger from "../../src/utils/logger";
import {
  computeBackoffDelay,
  isTransientError,
  withRetry,
} from "../../src/services/retry";

describe("retry service", () => {
  describe("isTransientError", () => {
    it("treats timeouts and network errors as transient", () => {
      expect(isTransientError(new Error("ETIMEDOUT"))).toBe(true);
      expect(isTransientError(new Error("fetch failed"))).toBe(true);
      expect(isTransientError(new Error("503 Service Unavailable"))).toBe(true);
    });

    it("treats validation and business errors as permanent", () => {
      expect(isTransientError(new Error("Invalid phone number"))).toBe(false);
      expect(isTransientError(new Error("Insufficient funds"))).toBe(false);
      expect(isTransientError(new Error("Bad Request"))).toBe(false);
      expect(isTransientError(new Error("Wrong number timeout"))).toBe(false);
      expect(isTransientError(new Error("Bad request timeout"))).toBe(false);
    });
  });

  describe("computeBackoffDelay", () => {
    it("doubles the delay each attempt without a cap", () => {
      const opts = { baseDelayMs: 100 };
      expect([1, 2, 3, 4].map((a) => computeBackoffDelay(a, opts))).toEqual([
        100, 200, 400, 800,
      ]);
    });

    it("caps the delay at maxDelayMs", () => {
      const opts = { baseDelayMs: 1000, maxDelayMs: 5000 };
      expect([1, 2, 3, 4, 10].map((a) => computeBackoffDelay(a, opts))).toEqual([
        1000, 2000, 4000, 5000, 5000,
      ]);
    });

    it("applies full jitter within [0, capped delay)", () => {
      const base = { baseDelayMs: 1000, maxDelayMs: 5000, jitter: "full" as const };
      expect(computeBackoffDelay(3, { ...base, random: () => 0 })).toBe(0);
      expect(computeBackoffDelay(3, { ...base, random: () => 0.5 })).toBe(2000);
      expect(computeBackoffDelay(10, { ...base, random: () => 0.999 })).toBe(4995);
    });
  });

  describe("withRetry", () => {
    it("waits a capped, jittered delay between retries", async () => {
      jest.useFakeTimers();
      jest.spyOn(logger, "warn").mockImplementation(() => {});
      let calls = 0;
      const fn = jest.fn(async () => {
        calls++;
        if (calls < 3) throw new Error("ETIMEDOUT");
        return "ok";
      });

      const promise = withRetry(fn, {
        maxAttempts: 3,
        baseDelayMs: 1000,
        maxDelayMs: 1500,
        jitter: "full",
        random: () => 0.5,
      });
      void promise.catch(() => undefined);

      await Promise.resolve();
      expect(fn).toHaveBeenCalledTimes(1);
      // attempt 1: 0.5 * min(1500, 1000) = 500
      await jest.advanceTimersByTimeAsync(500);
      expect(fn).toHaveBeenCalledTimes(2);
      // attempt 2: 0.5 * min(1500, 2000) = 750
      await jest.advanceTimersByTimeAsync(749);
      expect(fn).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toBe("ok");

      jest.useRealTimers();
    });

    it("succeeds on first attempt", async () => {
      const fn = jest.fn().mockResolvedValue(42);
      await expect(
        withRetry(fn, { maxAttempts: 3, baseDelayMs: 0 }),
      ).resolves.toBe(42);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it("allows a single attempt when maxAttempts is 1", async () => {
      const fn = jest.fn().mockResolvedValue("only-once");

      await expect(
        withRetry(fn, { maxAttempts: 1, baseDelayMs: 0 }),
      ).resolves.toBe("only-once");

      expect(fn).toHaveBeenCalledTimes(1);
    });

    it("retries transient errors with zero delay then succeeds", async () => {
      let calls = 0;
      const fn = jest.fn(async () => {
        calls++;
        if (calls < 3) throw new Error("ECONNRESET");
        return "ok";
      });
      const onRetry = jest.fn();
      await expect(
        withRetry(fn, { maxAttempts: 5, baseDelayMs: 0, onRetry }),
      ).resolves.toBe("ok");
      expect(fn).toHaveBeenCalledTimes(3);
      expect(onRetry).toHaveBeenCalledTimes(2);
    });

    it("waits with exponential backoff between transient retries", async () => {
      jest.useFakeTimers();
      const warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
      let calls = 0;
      const fn = jest.fn(async () => {
        calls++;
        if (calls < 3) {
          throw new Error("ETIMEDOUT");
        }
        return "ok";
      });

      const promise = withRetry(fn, { maxAttempts: 3, baseDelayMs: 100 });
      void promise.catch(() => undefined);

      await Promise.resolve();
      expect(fn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenNthCalledWith(
        1,
        { attempt: 1, maxAttempts: 3, error: "ETIMEDOUT" },
        "[retry] transient failure, backing off",
      );

      await jest.advanceTimersByTimeAsync(99);
      expect(fn).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      expect(fn).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenNthCalledWith(
        2,
        { attempt: 2, maxAttempts: 3, error: "ETIMEDOUT" },
        "[retry] transient failure, backing off",
      );

      await jest.advanceTimersByTimeAsync(199);
      expect(fn).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toBe("ok");
      expect(fn).toHaveBeenCalledTimes(3);

      jest.useRealTimers();
    });

    it("does not retry permanent errors", async () => {
      const fn = jest.fn().mockRejectedValue(new Error("Invalid amount"));
      const onRetry = jest.fn();
      await expect(
        withRetry(fn, { maxAttempts: 3, baseDelayMs: 0, onRetry }),
      ).rejects.toThrow("Invalid amount");
      expect(fn).toHaveBeenCalledTimes(1);
      expect(onRetry).not.toHaveBeenCalled();
    });

    it("throws when maxAttempts is less than 1", async () => {
      await expect(
        withRetry(jest.fn(), { maxAttempts: 0, baseDelayMs: 0 }),
      ).rejects.toThrow("maxAttempts must be at least 1");
    });

    it("throws after exhausting attempts on transient errors", async () => {
      const fn = jest.fn().mockRejectedValue(new Error("socket hang up"));
      await expect(
        withRetry(fn, { maxAttempts: 2, baseDelayMs: 0 }),
      ).rejects.toThrow("socket hang up");
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it("does not retry transient errors when the first attempt is also the last", async () => {
      const fn = jest.fn().mockRejectedValue(new Error("socket hang up"));
      const onRetry = jest.fn();

      await expect(
        withRetry(fn, { maxAttempts: 1, baseDelayMs: 0, onRetry }),
      ).rejects.toThrow("socket hang up");

      expect(fn).toHaveBeenCalledTimes(1);
      expect(onRetry).not.toHaveBeenCalled();
    });

    it("calls onRetry with the failed attempt metadata", async () => {
      let calls = 0;
      const fn = jest.fn(async () => {
        calls++;
        if (calls === 1) {
          throw new Error("503 Service Unavailable");
        }
        return "ok";
      });
      const onRetry = jest.fn();

      await expect(
        withRetry(fn, { maxAttempts: 2, baseDelayMs: 0, onRetry }),
      ).resolves.toBe("ok");

      expect(onRetry).toHaveBeenCalledWith(
        expect.objectContaining({
          attempt: 1,
          error: expect.any(Error),
        }),
      );
    });
  });
});
