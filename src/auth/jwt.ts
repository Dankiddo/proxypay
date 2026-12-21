import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import { RefreshTokenFamilyModel } from "../models/refreshTokenFamily";
import { redisClient } from "../config/redis";
import { pool } from "../config/database";

dotenv.config();

// Token lifetimes are configurable via environment variables so ops can adjust
// them without code changes. Accepted format: a number of seconds (e.g. "3600")
// or a duration string understood by jsonwebtoken/ms (e.g. "1h", "7d", "30m").
// Defaults preserve the previous hardcoded behavior when unset.
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "1h";
const REFRESH_TOKEN_EXPIRES_IN = process.env.JWT_REFRESH_TOKEN_EXPIRES_IN || "7d";
const refreshTokenFamilyModel = new RefreshTokenFamilyModel();

/**
 * Grace period (in seconds) added on top of the refresh token lifetime when
 * computing a family's `expires_at`.  This allows in-flight rotations to
 * complete while still bounding how long a family chain can live.
 */
const REFRESH_TOKEN_FAMILY_GRACE_PERIOD_SECONDS = Math.max(
  0,
  Number(process.env.JWT_REFRESH_TOKEN_FAMILY_GRACE_PERIOD_SECONDS ?? 60 * 60),
);

/**
 * Converts a duration string (e.g. "7d", "1h", "30m") or numeric seconds
 * value into a number of seconds.  Falls back to the provided default when the
 * value cannot be parsed.
 */
function durationToSeconds(value: string | number, fallbackSeconds: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const str = String(value).trim();
  if (/^\d+$/.test(str)) return parseInt(str, 10);
  const match = /^(\d+)\s*(s|m|h|d|w)$/i.exec(str);
  if (!match) return fallbackSeconds;
  const amount = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    s: 1,
    m: 60,
    h: 60 * 60,
    d: 24 * 60 * 60,
    w: 7 * 24 * 60 * 60,
  };
  return amount * (multipliers[unit] ?? 1);
}

/**
 * Computes the absolute expiry (Unix epoch seconds) for a refresh token family.
 * The family expires after the refresh token lifetime plus a grace period.
 */
export function computeRefreshTokenFamilyExpiresAt(nowSeconds: number = Math.floor(Date.now() / 1000)): number {
  const lifetimeSeconds = durationToSeconds(REFRESH_TOKEN_EXPIRES_IN, 7 * 24 * 60 * 60);
  return nowSeconds + lifetimeSeconds + REFRESH_TOKEN_FAMILY_GRACE_PERIOD_SECONDS;
}

// ---------------------------------------------------------------------------
// Refresh token rate limiting (#1023)
//
// The refresh endpoint must be rate limited per user to prevent an attacker
// from forging many refresh tokens and exhausting token storage / causing
// token lookup delays.  Default: 5 refresh requests per minute per user.
// ---------------------------------------------------------------------------
const REFRESH_RATE_LIMIT_MAX = Math.max(1, Number(process.env.REFRESH_RATE_LIMIT_MAX ?? 5));
const REFRESH_RATE_LIMIT_WINDOW_SECONDS = Math.max(1, Number(process.env.REFRESH_RATE_LIMIT_WINDOW_SECONDS ?? 60));
const refreshRateLimitKey = (userId: string) => `ratelimit:refresh:${userId}`;

/**
 * Enforces a per-user rate limit on refresh token generation.
 * Throws an Error with `code = "REFRESH_RATE_LIMITED"` when the limit is exceeded.
 *
 * Uses Redis when available (shared across instances); falls back to an
 * in-memory sliding window when Redis is not connected.
 */
const refreshRateLimitMemory = new Map<string, number[]>();

export async function enforceRefreshRateLimit(userId: string): Promise<void> {
  if (redisClient.isOpen) {
    const key = refreshRateLimitKey(userId);
    const count = await redisClient.incr(key);
    if (count === 1) {
      await redisClient.expire(key, REFRESH_RATE_LIMIT_WINDOW_SECONDS);
    }
    if (count > REFRESH_RATE_LIMIT_MAX) {
      const err = new Error("Too many refresh token requests. Please try again later.") as Error & { code?: string };
      err.code = "REFRESH_RATE_LIMITED";
      throw err;
    }
    return;
  }

  const now = Date.now();
  const windowMs = REFRESH_RATE_LIMIT_WINDOW_SECONDS * 1000;
  const entry = refreshRateLimitMemory.get(userId) ?? [];
  const recent = entry.filter((ts) => now - ts < windowMs);
  if (recent.length >= REFRESH_RATE_LIMIT_MAX) {
    refreshRateLimitMemory.set(userId, recent);
    const err = new Error("Too many refresh token requests. Please try again later.") as Error & { code?: string };
    err.code = "REFRESH_RATE_LIMITED";
    throw err;
  }
  recent.push(now);
  refreshRateLimitMemory.set(userId, recent);
}


function getJwtClaimConfig(): { issuer: string; audience: string } {
  return {
    issuer: process.env.JWT_ISSUER ?? "proxypay",
    audience: process.env.JWT_AUDIENCE ?? "proxypay",
  };
}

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
// Key rotation support (#628, #1080)
//
// Tokens are signed with a versioned key identified by a `kid` (key id) header
// claim.  Signing keys are persisted in the `jwt_signing_keys` table so that
// rotation happens automatically without a redeploy:
//
//   * The active key is loaded from the database at startup (or seeded from
//     JWT_SECRET on first boot).
//   * When the active key is older than JWT_KEY_ROTATION_INTERVAL_DAYS
//     (default 90 days) a new key is generated and promoted to "active".
//   * Superseded keys remain in the keystore for JWT_KEY_GRACE_PERIOD_DAYS
//     (default 7 days) so tokens issued before the rotation still verify.
//     After the grace period they are evicted and rejected.
//
// Environment variables:
//   JWT_SECRET                    — Seed secret used only when no key exists yet
//   JWT_KEY_ROTATION_INTERVAL_DAYS — Days before the active key is rotated (default 90)
//   JWT_KEY_GRACE_PERIOD_DAYS      — Days a superseded key stays valid (default 7)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

function rotationIntervalMs(): number {
  const days = Number(process.env.JWT_KEY_ROTATION_INTERVAL_DAYS ?? 90);
  return (Number.isFinite(days) && days > 0 ? days : 90) * DAY_MS;
}

function gracePeriodMs(): number {
  const days = Number(process.env.JWT_KEY_GRACE_PERIOD_DAYS ?? 7);
  return (Number.isFinite(days) && days >= 0 ? days : 7) * DAY_MS;
}

/** Grace period during which a superseded key remains valid (default 7 days in ms). */
export const KEY_ROTATION_GRACE_PERIOD_MS = gracePeriodMs();

export interface JwtKeyEntry {
  keyId: string;
  secret: string;
  /** Unix epoch (ms) from which this key is the active signing key. */
  activeSince: number;
  /** Unix epoch (ms) after which this key should be rejected (for old keys). */
  expiresAt?: number;
}

interface JwtSigningKeyRow {
  key_id: string;
  secret: string;
  active_since: string | number | Date;
  expires_at: string | number | Date | null;
  is_active: boolean;
}

function toEpochMs(value: string | number | Date | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function rowToEntry(row: JwtSigningKeyRow): JwtKeyEntry {
  return {
    keyId: row.key_id,
    secret: row.secret,
    activeSince: toEpochMs(row.active_since) ?? 0,
    expiresAt: toEpochMs(row.expires_at),
  };
}

// In-memory cache of the keystore, refreshed from the database.
let cachedKeyStore: JwtKeyEntry[] | null = null;

async function ensureSigningKeysTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS jwt_signing_keys (
      key_id VARCHAR(64) PRIMARY KEY,
      secret TEXT NOT NULL,
      active_since TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ,
      is_active BOOLEAN NOT NULL DEFAULT FALSE
    )
  `);
}

async function loadKeyStoreFromDb(): Promise<JwtKeyEntry[]> {
  await ensureSigningKeysTable();

  // Evict keys whose grace period has expired.
  await pool.query(
    `DELETE FROM jwt_signing_keys WHERE is_active = FALSE AND expires_at IS NOT NULL AND expires_at <= NOW()`,
  );

  const result = await pool.query<JwtSigningKeyRow>(
    `SELECT key_id, secret, active_since, expires_at, is_active
       FROM jwt_signing_keys
      ORDER BY is_active DESC, active_since DESC`,
  );

  let entries = result.rows.map(rowToEntry);

  if (entries.length === 0) {
    // First boot: seed the keystore from JWT_SECRET.
    const seedSecret = process.env.JWT_SECRET;
    if (!seedSecret) throw new Error("JWT_SECRET is not defined in environment variables");
    const seedKeyId = process.env.JWT_KEY_ID ?? `v1-${Date.now()}`;
    await pool.query(
      `INSERT INTO jwt_signing_keys (key_id, secret, active_since, expires_at, is_active)
       VALUES ($1, $2, NOW(), NULL, TRUE)
       ON CONFLICT (key_id) DO NOTHING`,
      [seedKeyId, seedSecret],
    );
    entries = [{ keyId: seedKeyId, secret: seedSecret, activeSince: Date.now() }];
  }

  cachedKeyStore = entries;
  return entries;
}

/**
 * Returns the live keystore: `[activeKey, ...previousKeys]`.
 * The keystore is loaded from the database and cached in memory.
 */
export async function getKeyStore(): Promise<JwtKeyEntry[]> {
  if (!cachedKeyStore) {
    return loadKeyStoreFromDb();
  }
  return cachedKeyStore;
}

/**
 * Synchronous accessor used by the signing/verification paths.  Requires the
 * keystore to have been loaded (via initKeyStore() or a prior async call).
 */
export function buildKeyStore(): JwtKeyEntry[] {
  if (cachedKeyStore && cachedKeyStore.length > 0) {
    return cachedKeyStore;
  }
  // Fall back to the environment-derived keystore until initKeyStore()
  // has loaded the persisted keys, so signing/verification keep working
  // during startup (and in contexts without database access).
  const activeSecret = process.env.JWT_SECRET;
  if (!activeSecret) throw new Error("JWT_SECRET is not defined in environment variables");
  const store: JwtKeyEntry[] = [
    { keyId: process.env.JWT_KEY_ID ?? "v1", secret: activeSecret, activeSince: 0 },
  ];
  const prevSecret = process.env.JWT_PREVIOUS_SECRET;
  const prevKeyId = process.env.JWT_PREVIOUS_KEY_ID;
  const prevIssuedAt = process.env.JWT_PREVIOUS_KEY_ISSUED_AT;
  if (prevSecret && prevKeyId) {
    const supersededAt = prevIssuedAt ? parseInt(prevIssuedAt, 10) * 1000 : Date.now();
    const expiresAt = supersededAt + KEY_ROTATION_GRACE_PERIOD_MS;
    if (Date.now() < expiresAt) {
      store.push({ keyId: prevKeyId, secret: prevSecret, activeSince: 0, expiresAt });
    }
  }
  return store;
}

/**
 * Returns the active signing key and whether it is due for rotation.
 * Used by the key-rotation script.
 */
export async function getActiveSigningKey(): Promise<{
  kid: string;
  expiresAt: Date;
  needsRotation: boolean;
} | null> {
  const store = await getKeyStore();
  const active = store[0];
  if (!active) return null;
  const expiresAt = new Date(active.activeSince + rotationIntervalMs());
  return {
    kid: active.keyId,
    expiresAt,
    needsRotation: Date.now() >= expiresAt.getTime(),
  };
}

/**
 * Loads the active signing key at startup and rotates it if it is older than
 * the configured rotation interval.
 */
export async function initKeyStore(): Promise<JwtKeyEntry[]> {
  const store = await loadKeyStoreFromDb();
  const active = store[0];
  if (active && Date.now() - active.activeSince >= rotationIntervalMs()) {
    return rotateSigningKey();
  }
  return store;
}

/**
 * Generates a new signing key, promotes it to active, and schedules the
 * previous active key for eviction after the grace period.
 */
export async function rotateSigningKey(): Promise<JwtKeyEntry[]> {
  await ensureSigningKeysTable();
  const now = Date.now();
  const newKeyId = `v${now}-${crypto.randomBytes(4).toString("hex")}`;
  const newSecret = crypto.randomBytes(48).toString("hex");
  const expiresAt = new Date(now + gracePeriodMs());

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE jwt_signing_keys
          SET is_active = FALSE,
              expires_at = COALESCE(expires_at, $1)
        WHERE is_active = TRUE`,
      [expiresAt],
    );
    await client.query(
      `INSERT INTO jwt_signing_keys (key_id, secret, active_since, expires_at, is_active)
       VALUES ($1, $2, NOW(), NULL, TRUE)`,
      [newKeyId, newSecret],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  return loadKeyStoreFromDb();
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
  const entry = buildKeyStore().find((k) => k.keyId === keyId);
  if (!entry) return undefined;
  if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) return undefined;
  return entry;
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

  const { issuer, audience } = getJwtClaimConfig();
  return jwt.sign({
    ...payload,
    ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options?.binding ? { binding: options.binding } : {}),
  }, signingKey.secret, {
    expiresIn: typeof expiresIn === 'string' ? expiresIn : expiresIn,
    keyid: signingKey.keyId,
    issuer,
    audience,
  } as jwt.SignOptions);
}

export function createSessionBinding(deviceId?: string, userAgent?: string): string {
  if (!deviceId || !userAgent) {
    throw new Error("Device ID and User-Agent required for session binding");
  }
  return crypto.createHash("sha256").update(`${deviceId}:${userAgent}`).digest("hex");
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


      const result = await multi.exec();
      if (result) return;
      // WATCH aborted because the session key changed concurrently; retry.
    } catch {
      try {
        await redisClient.unwatch();
      } catch {
        // Ignore unwatch errors; the retry loop re-reads current state.
      }
      if (attempt === maxAttempts - 1) return;
    }
  }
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
  await enforceRefreshRateLimit(userId);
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
  } as jwt.SignOptions);
  await refreshTokenFamilyModel.create({ user_id: userId, family_id: famId, token, parent_token: parentTokenId });
  return token;
}


/**
 * Verifies a JWT token and returns the decoded payload.
 *
 * Key rotation is supported: the `kid` header is read from the token and used
 * to look up the matching secret in the keystore.  During a rotation window
 * both the new and the previous key are accepted.  Tokens signed with an
 * expired or unknown key are rejected.
 *
 * @param token - JWT token to verify
 * @returns Decoded token payload
 * @throws Error if token is invalid, expired, or signed with an unknown/expired key
 */
export function verifyToken(token: string): JWTPayload {
  // Decode without verification first to read the `kid` header.
  const unverified = jwt.decode(token, { complete: true });
  const kid = (unverified?.header as any)?.kid as string | undefined;

  // Select the correct secret for this key id.
  let secret: string;
  if (kid) {
    const entry = findKeyById(kid);
    if (!entry) {
      throw new Error(`Invalid token: unknown or expired key id '${kid}'`);
    }
    secret = entry.secret;
  } else {
    // Tokens issued before key rotation support (no kid) fall back to the active secret.
    secret = getJwtSecret();
  }

  try {
    const { issuer, audience } = getJwtClaimConfig();
    const decoded = jwt.verify(token, secret, {
      clockTolerance: 60,
      issuer,
      audience,
    }) as JWTPayload;
    return decoded;
  } catch (error: unknown) {
    if (error instanceof jwt.TokenExpiredError) {
      throw new Error("Token has expired", { cause: error });
    } else if (error instanceof jwt.JsonWebTokenError) {
      throw new Error("Invalid token", { cause: error });
    } else {
      throw new Error("Token verification failed", { cause: error });
    }
  }
}

/**
 * Verifies a refresh token, detects reuse, and revokes family if reused
 * @param token - Refresh token to verify
 * @returns Decoded refresh token payload
 * @throws Error if token is invalid, expired, or reused
 */
export async function verifyRefreshToken(token: string): Promise<RefreshTokenPayload> {
  // Decode without verification first to read the `kid` header.
  const unverified = jwt.decode(token, { complete: true });
  const kid = (unverified?.header as any)?.kid as string | undefined;

  let secret: string;
  if (kid) {
    const entry = findKeyById(kid);
    if (!entry) throw new Error(`Invalid refresh token: unknown or expired key id '${kid}'`);
    secret = entry.secret;
  } else {
    secret = getJwtSecret();
  }

  let decoded: RefreshTokenPayload;
  try {
    decoded = jwt.verify(token, secret) as RefreshTokenPayload;
  } catch (error: unknown) {
    if (error instanceof jwt.TokenExpiredError) {
      throw new Error("Refresh token has expired", { cause: error });
    } else if (error instanceof jwt.JsonWebTokenError) {
      throw new Error("Invalid refresh token", { cause: error });
    } else {
      throw new Error("Refresh token verification failed", { cause: error });
    }
  }
  // Check for reuse
  const dbToken = await refreshTokenFamilyModel.findByToken(token);
  if (!dbToken || dbToken.is_revoked) {
    // Revoke the whole family if reused
    if (decoded.familyId && decoded.userId) {
      await refreshTokenFamilyModel.revokeFamily(decoded.familyId, decoded.userId, 'reuse_detected');
    }
    throw new Error("Refresh token reuse detected. All tokens in this chain are revoked. Please re-login.");
  }
  // Reject tokens whose family chain has exceeded the refresh lifetime plus
  // grace period (#1024), so an old token cannot be replayed to extend a chain.
  const familyCreatedAt = dbToken.created_at ? new Date(dbToken.created_at).getTime() / 1000 : undefined;
  if (familyCreatedAt !== undefined && Math.floor(Date.now() / 1000) > computeRefreshTokenFamilyExpiresAt(Math.floor(familyCreatedAt))) {
    if (decoded.familyId && decoded.userId) {
      await refreshTokenFamilyModel.revokeFamily(decoded.familyId, decoded.userId, 'family_expired');
    }
    throw new Error("Refresh token family not found or expired");
  }
  return decoded;
}

/**
 * Checks if a token is expired without throwing an error
 * @param token - JWT token to check
 * @returns True if token is expired, false otherwise
 */
export function isTokenExpired(token: string): boolean {
  try {
    verifyToken(token);
    return false;
  } catch (error) {
    return error instanceof Error && error.message === "Token has expired";
  }
}
