import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { redisClient } from "../../config/redis";
import {
  TWO_FACTOR_LOCKOUT_DURATION_SECONDS,
  TWO_FACTOR_MAX_ATTEMPTS,
  TwoFactorRateLimiter,
} from "../twoFactorRateLimiter";

jest.mock("../../config/redis", () => ({
  redisClient: {
    isOpen: true,
    get: jest.fn(),
    incr: jest.fn(),
    expire: jest.fn(),
    del: jest.fn(),
    ttl: jest.fn(),
  },
}));

jest.mock("../../utils/logger", () => ({
  __esModule: true,
  default: {
    warn: jest.fn(),
  },
}));

describe("TwoFactorRateLimiter", () => {
  const limiter = new TwoFactorRateLimiter();
  const redis = redisClient as unknown as {
    isOpen: boolean;
    get: jest.Mock;
    incr: jest.Mock;
    expire: jest.Mock;
    del: jest.Mock;
    ttl: jest.Mock;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    redis.isOpen = true;
    redis.get.mockResolvedValue(null);
    redis.incr.mockResolvedValue(1);
    redis.expire.mockResolvedValue(true);
    redis.del.mockResolvedValue(1);
    redis.ttl.mockResolvedValue(TWO_FACTOR_LOCKOUT_DURATION_SECONDS);
  });

  it("locks at the configured failed-attempt threshold", async () => {
    redis.get.mockResolvedValue(String(TWO_FACTOR_MAX_ATTEMPTS - 1));
    await expect(limiter.isLocked("user-1")).resolves.toBe(false);

    redis.get.mockResolvedValue(String(TWO_FACTOR_MAX_ATTEMPTS));
    await expect(limiter.isLocked("user-1")).resolves.toBe(true);
  });

  it("applies the cooldown when recording the first failure", async () => {
    await expect(limiter.incrementFailures("user-1")).resolves.toBe(1);

    expect(redis.incr).toHaveBeenCalledWith("2fa:lockout:user-1");
    expect(redis.expire).toHaveBeenCalledWith(
      "2fa:lockout:user-1",
      TWO_FACTOR_LOCKOUT_DURATION_SECONDS,
    );
  });

  it("does not reset the cooldown on subsequent failures", async () => {
    redis.incr.mockResolvedValue(2);
    await limiter.incrementFailures("user-1");

    expect(redis.expire).not.toHaveBeenCalled();
  });

  it("starts a full cooldown when the account is locked", async () => {
    redis.incr.mockResolvedValue(TWO_FACTOR_MAX_ATTEMPTS);
    await limiter.incrementFailures("user-1");

    expect(redis.expire).toHaveBeenCalledWith(
      "2fa:lockout:user-1",
      TWO_FACTOR_LOCKOUT_DURATION_SECONDS,
    );
  });

  it("fails closed when Redis is unavailable", async () => {
    redis.isOpen = false;

    await expect(limiter.isLocked("user-1")).rejects.toThrow(
      "2FA rate limiter is unavailable",
    );
    await expect(limiter.incrementFailures("user-1")).rejects.toThrow(
      "2FA rate limiter is unavailable",
    );
  });
});
