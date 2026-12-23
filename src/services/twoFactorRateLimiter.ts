import { redisClient } from "../config/redis";
import logger from "../utils/logger";

export const TWO_FACTOR_MAX_ATTEMPTS = 5;
export const TWO_FACTOR_LOCKOUT_DURATION_SECONDS = 60 * 60;
export const TWO_FACTOR_LOCKOUT_DURATION_MINUTES =
  TWO_FACTOR_LOCKOUT_DURATION_SECONDS / 60;

export class TwoFactorRateLimiter {
  private redisPrefix = "2fa:lockout:";

  private ensureAvailable(): void {
    if (!redisClient.isOpen) {
      throw new Error("2FA rate limiter is unavailable");
    }
  }

  private getKey(userId: string): string {
    return `${this.redisPrefix}${userId}`;
  }

  /**
   * Check if a user is currently locked out from 2FA
   */
  async isLocked(userId: string): Promise<boolean> {
    this.ensureAvailable();

    const attempts = await redisClient.get(this.getKey(userId));
    return (
      attempts !== null &&
      parseInt(String(attempts), 10) >= TWO_FACTOR_MAX_ATTEMPTS
    );
  }

  /**
   * Increment the failed attempt counter for a user
   * @returns The new attempt count
   */
  async incrementFailures(userId: string): Promise<number> {
    this.ensureAvailable();

    const key = this.getKey(userId);
    const count = await redisClient.incr(key);

    if (count === 1 || Number(count) === TWO_FACTOR_MAX_ATTEMPTS) {
      await redisClient.expire(key, TWO_FACTOR_LOCKOUT_DURATION_SECONDS);
    }

    if (Number(count) >= TWO_FACTOR_MAX_ATTEMPTS) {
      logger.warn(`[2FA] User ${userId} has been locked out after ${count} failed attempts`);
    }

    return Number(count);
  }

  /**
   * Reset the failed attempt counter for a user (called on success)
   */
  async resetFailures(userId: string): Promise<void> {
    this.ensureAvailable();

    await redisClient.del(this.getKey(userId));
  }

  /**
   * Get the number of remaining attempts before lockout
   */
  async getRemainingTries(userId: string): Promise<number> {
    this.ensureAvailable();

    const attemptsRaw = await redisClient.get(this.getKey(userId));
    const attempts = attemptsRaw ? parseInt(String(attemptsRaw), 10) : 0;
    return Math.max(0, TWO_FACTOR_MAX_ATTEMPTS - attempts);
  }

  /**
   * Get the seconds remaining until the lockout expires
   */
  async getLockoutTimeRemaining(userId: string): Promise<number> {
    this.ensureAvailable();

    const ttl = await redisClient.ttl(this.getKey(userId));
    return Math.max(0, Number(ttl));
  }
}

export const twoFactorRateLimiter = new TwoFactorRateLimiter();
