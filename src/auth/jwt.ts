import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import { RefreshTokenFamilyModel } from "../models/refreshTokenFamily";
import { redisClient } from "../config/redis";

dotenv.config();

const JWT_EXPIRES_IN = "1h";
const REFRESH_TOKEN_EXPIRES_IN = "7d";
const refreshTokenFamilyModel = new RefreshTokenFamilyModel();

export interface JWTImpersonationClaim {
  active: true;
  readOnly: true;
  actorUserId: string;
  actorRole: string;
  targetUserId: string;
  reason: string;
  issuedAt: string;
}

interface GenerateTokenOptions {
  expiresIn?: string | number;
  sessionId?: string;
  binding?: string;
  /** Override which key id to use when signing (defaults to current active key). */
  keyId?: string;
}

// ---------------------------------------------------------------------------
// Key rotation support (#628)
//
// Tokens are signed with a versioned key identified by a `kid` (key id) header
// claim.  During rotation a NEW key is promoted to "active"; the previous key
// remains in the keystore for GRACE_PERIOD_MS (7 days) so that tokens issued
// before the rotation continue to verify.  After the grace period the old key
// is automatically evicted.
//
// Environment variables:
//   JWT_SECRET              — The current active signing secret (always required)
//   JWT_KEY_ID              — Identifier for JWT_SECRET (defaults to "v1")
//   JWT_PREVIOUS_SECRET     — The previous secret still accepted during rotation
//   JWT_PREVIOUS_KEY_ID     — Identifier for JWT_PREVIOUS_SECRET
//   JWT_PREVIOUS_KEY_ISSUED_AT — Unix epoch (seconds) when the old key was superseded;
//                               used to enforce the 7-day grace window
// ---------------------------------------------------------------------------

/** Grace period during which a superseded key remains valid (7 days in ms). */
export const KEY_ROTATION_GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;

export interface JwtKeyEntry {
  keyId: string;
  secret: string;
  /** Unix epoch (ms) from which this key is the active signing key. */
  activeSince: number;
  /** Unix epoch (ms) after which this key should be rejected (for old keys). */
  expiresAt?: number;
}

/**
 * Returns the live keystore: `[activeKey, ...previousKeys]`.
 * Keys are derived from environment variables so they rotate without a redeploy
 * (assuming the environment is updated before old tokens expire).
 *
 * Exported so tests can inspect the keystore without reaching into internals.
 */
export function buildKeyStore(): JwtKeyEntry[] {
  const activeSecret = process.env.JWT_SECRET;
  if (!activeSecret) throw new Error("JWT_SECRET is not defined in environment variables");

  const activeKeyId = process.env.JWT_KEY_ID ?? "v1";
  const store: JwtKeyEntry[] = [
    { keyId: activeKeyId, secret: activeSecret, activeSince: 0 },
  ];

  const prevSecret = process.env.JWT_PREVIOUS_SECRET;
  const prevKeyId = process.env.JWT_PREVIOUS_KEY_ID;
  const prevIssuedAt = process.env.JWT_PREVIOUS_KEY_ISSUED_AT;

  if (prevSecret && prevKeyId) {
    const supersededAt = prevIssuedAt ? parseInt(prevIssuedAt, 10) * 1000 : Date.now();
    const expiresAt = supersededAt + KEY_ROTATION_GRACE_PERIOD_MS;

    // Only include the old key if we are still within the grace period.
    if (Date.now() < expiresAt) {
      store.push({ keyId: prevKeyId, secret: prevSecret, activeSince: 0, expiresAt });
    }
  }

  return store;
}

/**
 * Returns the active signing key entry (always the first entry in the store).
 */
function getActiveKey(): JwtKeyEntry {
  return buildKeyStore()[0];
}

/**
 * Looks up a key by its `kid` identifier.  Returns `undefined` if the key is
 * not in the store or its grace period has expired.
 */
export function findKeyById(keyId: string): JwtKeyEntry | undefined {
  return buildKeyStore().find((k) => k.keyId === keyId);
}

// Keep a thin backward-compat helper so internal code that still calls
// getJwtSecret() continues to work.
function getJwtSecret(): string {
  return getActiveKey().secret;
}

export interface JWTPayload {
  userId: string;
  email: string;
  role?: string;
  impersonation?: JWTImpersonationClaim;
  tokenVersion?: number;
  sessionId?: string;
  binding?: string;
  iat?: number;
  exp?: number;
}

export interface RefreshTokenPayload {
  userId: string;
  familyId: string;
  tokenId: string;
  parentTokenId?: string;
  sessionId?: string;
  binding?: string;
  iat?: number;
  exp?: number;
}


/**
 * Generates a JWT token for the given user payload.
 *
 * The token header will include the `kid` of the active signing key, enabling
 * verifyToken() to select the correct key during a rotation window.
 *
 * @param payload - User data to include in the token
 * @returns Signed JWT token
 */
export function generateToken(
  payload: Omit<JWTPayload, "iat" | "exp">,
  options?: GenerateTokenOptions,
): string {
  const expiresIn = options?.expiresIn ?? JWT_EXPIRES_IN;

  // Select the signing key — allow callers to override (useful in tests)
  let signingKey: JwtKeyEntry;
  if (options?.keyId) {
    const found = findKeyById(options.keyId);
    if (!found) throw new Error(`Unknown keyId: ${options.keyId}`);
    signingKey = found;
  } else {
    signingKey = getActiveKey();
  }

  return jwt.sign({
    ...payload,
    ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options?.binding ? { binding: options.binding } : {}),
  }, signingKey.secret, {
    expiresIn: typeof expiresIn === 'string' ? expiresIn : expiresIn,
    keyid: signingKey.keyId,
  } as jwt.SignOptions);
}

export function createSessionBinding(deviceId?: string, userAgent?: string): string {
  return crypto.createHash("sha256").update(`${deviceId ?? ""}:${userAgent ?? ""}`).digest("hex");
}

const sessionKey = (sessionId: string) => `jwt:session:${sessionId}`;
const userSessionsKey = (userId: string) => `user:${userId}:jwt_sessions`;
const revokedSessionKey = (sessionId: string) => `jwt:revoked:${sessionId}`;

export async function registerJwtSession(
  userId: string,
  sessionId: string,
  binding: string,
  expiresAt: number,
): Promise<void> {
  if (!redisClient.isOpen) return;
  const maxSessions = Math.max(1, Number(process.env.JWT_MAX_CONCURRENT_SESSIONS ?? 5));
  const ttl = Math.max(1, expiresAt - Math.floor(Date.now() / 1000));
  const sessionsKey = userSessionsKey(userId);

  await redisClient.set(sessionKey(sessionId), JSON.stringify({ userId, binding }), { EX: ttl });
  await redisClient.zAdd(sessionsKey, [{ score: Date.now(), value: sessionId }]);
  await redisClient.expire(sessionsKey, ttl);

  const sessions = await redisClient.zRange(sessionsKey, 0, -1);
  for (const oldSessionId of sessions.slice(0, Math.max(0, sessions.length - maxSessions))) {
    await redisClient.del(sessionKey(oldSessionId));
    await redisClient.zRem(sessionsKey, oldSessionId);
  }
}

/**
 * Atomically revokes a JWT session using Redis WATCH/MULTI compare-and-swap.
 *
 * Concurrent revocations (or a revocation racing with a session lookup) are
 * serialized by Redis: the WATCH on the session key aborts the transaction if
 * the key changed between read and write, and the retry loop re-reads the
 * latest state.  A tombstone key is written so that any in-flight request that
 * already read the session before revocation will observe the revocation on
 * its next check.
 */
export async function revokeJwtSession(sessionId: string, userId?: string): Promise<void> {
  if (!redisClient.isOpen) return;
  const key = sessionKey(sessionId);
  const maxAttempts = 5;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await redisClient.watch(key);
    try {
      const current = await redisClient.get(key);
      const ttl = current ? await redisClient.ttl(key) : 0;
      const tombstoneTtl = ttl > 0 ? ttl : 60;

      const multi = redisClient.multi();
      multi.set(revokedSessionKey(sessionId), "1", { EX: tombstoneTtl });
      multi.del(key);
      if (userId) {
        multi.zRem(userSessionsKey(userId), sessionId);
      }
      const results = await multi.exec();
      if (results !== null) return;
    } catch (err) {
      await redisClient.unwatch().catch(() => undefined);
      throw err;
    }
  }

  // Fallback: best-effort revocation if CAS kept failing under contention.
  await redisClient.set(revokedSessionKey(sessionId), "1", { EX: 60 });
  await redisClient.del(key);
  if (userId) {
    await redisClient.zRem(userSessionsKey(userId), sessionId);
  }
}

/**
 * Checks whether a session has been revoked.  Returns true if a revocation
 * tombstone exists for the session id.
 */
export async function isJwtSessionRevoked(sessionId: string): Promise<boolean> {
  if (!redisClient.isOpen) return false;
  const revoked = await redisClient.get(revokedSessionKey(sessionId));
  return revoked !== null;
}

/**
 * Generates a refresh token and tracks its family chain
 * @param userId - User's ID
 * @param familyId - Family chain ID (new for first token)
 * @param parentTokenId - Parent token ID (if rotating)
 * @returns Signed refresh token
 */
export async function generateRefreshToken(
  userId: string,
  familyId?: string,
  parentTokenId?: string,
  session?: { sessionId: string; binding: string },
): Promise<string> {
  const tokenId = uuidv4();
  const famId = familyId || uuidv4();
  const payload: RefreshTokenPayload = {
    userId,
    familyId: famId,
    tokenId,
    parentTokenId,
    ...session,
  };
  const signingKey = getActiveKey();
  const token = jwt.sign(payload, signingKey.secret, {
    expiresIn: REFRESH_TOKEN_EXPIRES_IN,
    keyid: signingKey.keyId,
  });
  await refreshTokenFamilyModel.create({ user_id: userId, family_id: famId, token, parent_token: parentTokenId });
  return token;
}


/**
 * Verifies a JWT token and returns the decoded payload.
 *
 * Key rotation is supported: the `kid` header is read from the token and used
 * to look up the matching secret in the keystore.  During a rotation window
 * both the new and t

/* … truncated 3382 chars — edit only what you need near the top … */
