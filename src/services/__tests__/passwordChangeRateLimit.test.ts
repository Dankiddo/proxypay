jest.mock("../../config/database", () => ({ pool: { query: jest.fn() } }));

const store = new Map<string, { value: string; expiresAt: number }>();
let redisDown = false;

jest.mock("../../config/redis", () => ({
  flushUserSessions: jest.fn(),
  redisClient: {
    set: jest.fn(async (key: string, value: string, opts: { NX?: boolean; PX: number }) => {
      if (redisDown) throw new Error("redis down");
      const existing = store.get(key);
      if (opts.NX && existing && existing.expiresAt > Date.now()) return null;
      store.set(key, { value, expiresAt: Date.now() + opts.PX });
      return "OK";
    }),
    pTTL: jest.fn(async (key: string) => {
      if (redisDown) throw new Error("redis down");
      const existing = store.get(key);
      return existing ? existing.expiresAt - Date.now() : -2;
    }),
  },
}));

import express from "express";
import request from "supertest";
import {
  consumePasswordChangeSlot,
  resetPasswordChangeRateLimitFallback,
  PASSWORD_CHANGE_LIMIT_WINDOW_MS,
} from "../userService";
import { passwordChangeRateLimiter } from "../../middleware/passwordChangeRateLimit";

beforeEach(() => {
  store.clear();
  redisDown = false;
  resetPasswordChangeRateLimitFallback();
});

describe("consumePasswordChangeSlot", () => {
  it("allows the first change and blocks further changes within an hour", async () => {
    expect(await consumePasswordChangeSlot("u1")).toEqual({ allowed: true, retryAfterSeconds: 0 });

    const second = await consumePasswordChangeSlot("u1");
    expect(second.allowed).toBe(false);
    expect(second.retryAfterSeconds).toBeGreaterThan(0);
    expect(second.retryAfterSeconds).toBeLessThanOrEqual(PASSWORD_CHANGE_LIMIT_WINDOW_MS / 1000);
  });

  it("limits each user independently", async () => {
    expect((await consumePasswordChangeSlot("u1")).allowed).toBe(true);
    expect((await consumePasswordChangeSlot("u2")).allowed).toBe(true);
  });

  it("allows another change once the window has expired", async () => {
    await consumePasswordChangeSlot("u1");
    store.get("pwchange:ratelimit:u1")!.expiresAt = Date.now() - 1;
    expect((await consumePasswordChangeSlot("u1")).allowed).toBe(true);
  });

  it("still enforces the limit via the in-memory fallback when Redis fails", async () => {
    redisDown = true;
    const now = 1_000_000;
    expect((await consumePasswordChangeSlot("u1", now)).allowed).toBe(true);
    expect(await consumePasswordChangeSlot("u1", now + 60_000)).toEqual({
      allowed: false,
      retryAfterSeconds: (PASSWORD_CHANGE_LIMIT_WINDOW_MS - 60_000) / 1000,
    });
    expect(
      (await consumePasswordChangeSlot("u1", now + PASSWORD_CHANGE_LIMIT_WINDOW_MS)).allowed,
    ).toBe(true);
  });
});

describe("passwordChangeRateLimiter middleware", () => {
  const buildApp = (userId?: string) => {
    const app = express();
    app.use((req, _res, next) => {
      if (userId) (req as any).user = { id: userId };
      next();
    });
    app.post("/password", passwordChangeRateLimiter, (_req, res) => {
      res.status(200).json({ ok: true });
    });
    return app;
  };

  it("returns 401 without an authenticated user", async () => {
    await request(buildApp()).post("/password").expect(401);
  });

  it("returns 429 with Retry-After on a second change within the hour", async () => {
    const app = buildApp("u1");
    await request(app).post("/password").expect(200);
    const res = await request(app).post("/password").expect(429);
    expect(res.body.error).toBe("TOO_MANY_PASSWORD_CHANGES");
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
  });
});
