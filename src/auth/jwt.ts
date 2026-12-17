
import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import { RefreshTokenFamilyModel } from "../models/refreshTokenFamily";
import { redisClient } from "../config/redis";
import { pool } from "../config/database";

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
  if (!cachedKeyStore || cachedKeyStore.length === 0) {
    throw new Error("JWT keystore has not been initialized; call initKeyStore() at startup");
  }
  return cachedKeyStore;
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
    const decoded = jwt.verify(token, secret, { clockTolerance: 60 }) as JWTPayload;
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
