import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import { config } from "../config/env";

/**
 * Stable machine-readable error codes for the auth middleware.
 * These codes are part of the public API contract and must not change
 * across API versions.
 */
export enum AuthErrorCode {
  MISSING_SIGNATURE = "MISSING_SIGNATURE",
  INVALID_SIGNATURE = "INVALID_SIGNATURE",
  SERVER_MISCONFIGURED = "SERVER_MISCONFIGURED",
  FORBIDDEN = "FORBIDDEN",
  UNSUPPORTED_MEDIA_TYPE = "UNSUPPORTED_MEDIA_TYPE",
}

/**
 * Typed error for expected domain failures. Forwarded to the shared error
 * middleware via `next(err)` so status/code mapping stays centralized.
 */
export class AuthError extends Error {
  public readonly code: AuthErrorCode;
  public readonly status: number;

  constructor(code: AuthErrorCode, status: number, message: string) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Strictly enforce `Content-Type: application/json` on mutating requests.
 *
 * Rejects POST/PUT/PATCH requests that omit the header or send any other
 * media type (e.g. form-encoded payloads) with a 415 so downstream JSON
 * schema validation cannot be bypassed by a different encoding.
 */
export const requireJsonContentType = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const method = req.method.toUpperCase();
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") {
    return next();
  }

  const contentType = req.headers["content-type"];
  const mediaType = (contentType || "").split(";")[0].trim().toLowerCase();

  if (mediaType !== "application/json") {
    return next(
      new AuthError(
        AuthErrorCode.UNSUPPORTED_MEDIA_TYPE,
        415,
        "Content-Type must be application/json",
      ),
    );
  }

  return next();
};

function getRawBody(req: Request): Buffer {
  // body parsers can attach a raw body buffer to the request (app.ts config).
  // Fallback to JSON.stringify for environments that don't provide rawBody.
  const anyReq = req as any;
  if (anyReq.rawBody && Buffer.isBuffer(anyReq.rawBody)) {
    return anyReq.rawBody as Buffer;
  }

  // If no rawBody is available, fall back to stable string encoding of req.body
  try {
    return Buffer.from(JSON.stringify(req.body));
  } catch (e) {
    return Buffer.from("");
  }
}

export const verifyWebhookSignature = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const signatureHeader = (req.headers["x-bridge-signature"] ||
    req.headers["x-bridge-signature-256"]) as string | undefined;

  if (!signatureHeader) {
    return next(
      new AuthError(
        AuthErrorCode.MISSING_SIGNATURE,
        401,
        "Missing signature header",
      ),
    );
  }

  if (!config.webhookSecret) {
    console.error("WEBHOOK_SECRET not configured; rejecting webhook request");
    return next(
      new AuthError(
        AuthErrorCode.SERVER_MISCONFIGURED,
        500,
        "Server misconfigured",
      ),
    );
  }

  const raw = getRawBody(req);
  const expected = crypto
    .createHmac("sha256", config.webhookSecret)
    .update(raw)
    .digest("hex");

  try {
    const sigBuf = Buffer.from(signatureHeader, "utf8");
    const expectedBuf = Buffer.from(expected, "utf8");
    if (
      sigBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(sigBuf, expectedBuf)
    ) {
      return next();
    }
  } catch (e) {
    // fall through to unauthorized below
  }

  return next(
    new AuthError(AuthErrorCode.INVALID_SIGNATURE, 401, "Invalid signature"),
  );
};

/**
 * Role-based access control middleware.
 *
 * Grants access only when the authenticated principal carries one of the
 * allowed roles. The principal is resolved from `req.user` (populated by an
 * upstream authentication middleware) or, as a fallback, from the
 * `x-bridge-role` header for service-to-service calls.
 *
 * Denied requests are rejected with a typed 403 so the shared error
 * middleware can map the response consistently.
 */
export const requireRole = (...allowedRoles: string[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const anyReq = req as any;
    const role: string | undefined =
      anyReq.user?.role ||
      (req.headers["x-bridge-role"] as string | undefined);

    if (!role || !allowedRoles.includes(role)) {
      return next(
        new AuthError(AuthErrorCode.FORBIDDEN, 403, "Insufficient permissions"),
      );
    }

    return next();
  };
};

/**
 * Convenience guard for admin-only routes (e.g. detailed health diagnostics).
 */
export const requireAdmin = requireRole("admin");

/**
 * SEP-10 challenge validation and replay protection.
 *
 * Enforces:
 *  - home domain (manage_data name/value and web_auth_domain)
 *  - server account / signer
 *  - time bounds (minTime/maxTime)
 *  - single-use semantics via a consumed-challenge cache (Redis-backed when
 *    available, in-memory fallback otherwise)
 */

const CHALLENGE_TTL_SECONDS = 15 * 60;

// In-memory fallback cache for consumed challenge IDs.
const consumedChallenges = new Map<string, number>();

function pruneConsumed(now: number) {
  for (const [id, expiresAt] of consumedChallenges) {
    if (expiresAt <= now) {
      consumedChallenges.delete(id);
    }
  }
}

function getRedisClient(): any | null {
  const anyConfig = config as any;
  if (anyConfig.redisClient) {
    return anyConfig.redisClient;
  }
  return null;
}

/**
 * Atomically mark a challenge ID as consumed. Returns true if the ID was
 * newly consumed, false if it was already used (replay).
 */
async function consumeChallengeId(id: string): Promise<boolean> {
  const redis = getRedisClient();
  if (redis && typeof redis.set === "function") {
    try {
      const result = await redis.set(
        `sep10:challenge:${id}`,
        "1",
        "EX",
        CHALLENGE_TTL_SECONDS,
        "NX",
      );
      return result === "OK";
    } catch (e) {
      console.error("Redis error while consuming SEP-10 challenge", e);
      // Fail closed: reject if we cannot guarantee single-use.
      return false;
    }
  }

  const now = Date.now();
  pruneConsumed(now);
  if (consumedChallenges.has(id)) {
    return false;
  }
  consumedChallenges.set(id, now + CHALLENGE_TTL_SECONDS * 1000);
  return true;
}

export interface Sep10ChallengeOperation {
  type: string;
  name?: string;
  value?: string;
  source_account?: string;
}

export interface Sep10Challenge {
  id: string;
  sourceAccount: string;
  operations: Sep10ChallengeOperation[];
  minTime: number;
  maxTime: number;
  signatures: Array<{ key: string; valid: boolean }>;
}

export interface Sep10ValidationOptions {
  homeDomain: string;
  serverAccount: string;
  webAuthDomain?: string;
  now?: number;
}

export type Sep10ValidationResult =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Validate a parsed SEP-10 challenge transaction against the configured
 * home domain, server account, time bounds, and single-use semantics.
 */
export async function validateSep10Challenge(
  challenge: Sep10Challenge,
  options: Sep10ValidationOptions,
): Promise<Sep10ValidationResult> {
  const { homeDomain, serverAccount, webAuthDomain } = options;
  const now = options.now ?? Math.floor(Date.now() / 1000);

  if (!challenge || !challenge.id) {
    return { ok: false, reason: "Missing challenge id" };
  }

  // Server account must be the transaction source.
  if (challenge.sourceAccount !== serverAccount) {
    return { ok: false, reason: "Challenge source account mismatch" };
  }

  // Time bounds must be present and currently valid.
  if (!challenge.minTime || !challenge.maxTime) {
    return { ok: false, reason: "Challenge missing time bounds" };
  }
  if (now < challenge.minTime) {
    return { ok: false, reason: "Challenge not yet valid" };
  }
  if (now > challenge.maxTime) {
    return { ok: false, reason: "Challenge expired" };
  }

  // Must be signed by the configured server account.
  const serverSig = challenge.signatures.find(
    (sig) => sig.key === serverAccount && sig.valid,
  );
  if (!serverSig) {
    return { ok: false, reason: "Challenge not signed by server account" };
  }

  const ops = challenge.operations || [];
  if (ops.length === 0) {
    return { ok: false, reason: "Challenge has no operations" };
  }

  // Validate every operation against the configured home domain.
  for (const op of ops) {
    if (op.type !== "manage_data") {
      return { ok: false, reason: `Unexpected operation type: ${op.type}` };
    }
    if (op.source_account && op.source_account !== serverAccount) {
      return { ok: false, reason: "Operation source account mismatch" };
    }

    if (op.name === `${homeDomain} auth`) {
      // manage_data name must be "<homeDomain> auth" and value non-empty.
      if (!op.value) {
        return { ok: false, reason: "Missing challenge value"

/* … truncated 583 chars — edit only what you need near the top … */
