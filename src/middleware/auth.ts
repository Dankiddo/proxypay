import { Request, Response, NextFunction } from "express";
import { verifyOAuthAccessToken } from "../auth/oauth";
import { verifyToken, createSessionBinding, JWTPayload } from "../auth/jwt";
import { ADMIN_API_KEY } from "../config/env";
import { redisClient } from "../config/redis";
import { getAdminSep10Service } from "../stellar/adminSep10";
import { evaluateGeoLoginAccess } from "../auth/geo";
import { queryRead } from "../config/database";
import { ScopeGroup } from "../auth/apikeys";
import { checkAccountStatus } from "./checkAccountStatus";

type RequestUser = {
  id: string;
  role: string;
  clientId?: string;
  scopes?: string[];
  [key: string]: unknown;
};

export interface AuthRequest extends Request {
  user?: RequestUser;
}

const SAFE_IMPERSONATION_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function logImpersonationEvent(
  event: "IMPERSONATION_MUTATION_BLOCKED",
  req: Request,
  claims: JWTPayload,
): void {
  console.warn("[IMPERSONATION]", {
    event,
    actorUserId: claims.impersonation?.actorUserId,
    actorRole: claims.impersonation?.actorRole,
    impersonatedUserId: claims.userId,
    reason: claims.impersonation?.reason,
    method: req.method,
    path: req.originalUrl,
    ip: req.ip,
    userAgent: req.get("user-agent"),
    timestamp: new Date().toISOString(),
  });
}

function rejectMutationDuringImpersonation(
  req: Request,
  res: Response,
  claims: JWTPayload,
): boolean {
  if (
    claims.impersonation?.active &&
    claims.impersonation.readOnly &&
    !SAFE_IMPERSONATION_METHODS.has(req.method.toUpperCase())
  ) {
    logImpersonationEvent("IMPERSONATION_MUTATION_BLOCKED", req, claims);
    res.status(403).json({
      error: "Impersonation session is read-only",
      message: "Mutations are disabled while impersonating a user",
    });
    return true;
  }

  return false;
}

/**
 * Resolve whether the current request is a read-only impersonation session.
 * Checks the JWT claim first, then falls back to the persisted impersonation
 * record in the database so the flag is enforced even if middleware is bypassed.
 */
async function isReadOnlyImpersonation(req: Request): Promise<boolean> {
  const claims = req.jwtUser;
  if (claims?.impersonation?.active && claims.impersonation.readOnly) {
    return true;
  }

  const impersonatedUserId = claims?.impersonation?.active
    ? claims.userId
    : undefined;
  if (!impersonatedUserId) {
    return false;
  }

  try {
    const result = await queryRead(
      `SELECT read_only
         FROM impersonation_sessions
        WHERE impersonated_user_id = $1
          AND revoked_at IS NULL
          AND expires_at > NOW()
        ORDER BY created_at DESC
        LIMIT 1`,
      [impersonatedUserId],
    );
    return result.rows[0]?.read_only === true;
  } catch (err) {
    console.error("[isReadOnlyImpersonation] DB lookup failed:", err);
    return false;
  }
}

declare module "express-serve-static-core" {
  interface Request {
    jwtUser?: JWTPayload;
    user?: RequestUser;
    userRole?: string;
    userPermissions?: string[];
    twoFactorVerified?: boolean;
  }
}

/**
 * Middleware to require a valid administrative API key, OAuth token, or admin SEP-10 token.
 *
 * API key resolution order:
 *  1. Match against DB `api_keys` table — attaches the key's real `permissions` bitmask.
 *  2. Fall back to ADMIN_API_KEY env var (system key) — grants ScopeGroup.FULL_ACCESS.
 */
export const requireAuth = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const apiKey = req.header("X-API-Key");

  if (apiKey) {
    // 1. Look up from the database first (scoped keys)
    try {
      const result = await queryRead(
        `SELECT permissions, is_active, expires_at
           FROM api_keys
          WHERE key = $1
          LIMIT 1`,
        [apiKey],
      );

      if (result.rows.length > 0) {
        const row = result.rows[0];
        if (!row.is_active) {
          return res.status(401).json({ error: "Unauthorized", message: "API key is inactive" });
        }
        if (row.expires_at && new Date(row.expires_at) < new Date()) {
          return res.status(401).json({ error: "Unauthorized", message: "API key has expired" });
        }

        (req as AuthRequest).user = { id: "api-key-user", role: "admin" };
        (req as any).apiKeyPermissions = row.permissions;
        return next();
      }
    } catch (err) {
      // DB lookup failure — fall through to env-var check so a DB outage doesn't
      // lock out the system admin key.
      console.error("[requireAuth] DB api_keys lookup failed:", err);
    }

    // 2. Fall back to system ADMIN_API_KEY env var
    if (apiKey === ADMIN_API_KEY) {
      (req as AuthRequest).user = { id: "admin-system", role: "admin" };
      (req as any).apiKeyPermissions = ScopeGroup.FULL_ACCESS;
      return next();
    }

    return res.status(401).json({ error: "Unauthorized", message: "Invalid API key" });
  }

  const authorization = req.header("Authorization");
  const bearerToken = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];

  if (bearerToken) {
    // First try OAuth token
    try {
      const claims = verifyOAuthAccessToken(bearerToken);
      (req as AuthRequest).user = {
        id: claims.sub,
        role: claims.role,
        clientId: claims.client_id,
        scopes: claims.scope.split(/\s+/).filter(Boolean),
      };
      return next();
    } catch {
      // If OAuth fails, try admin SEP-10 token
      try {
        const adminSep10Service = getAdminSep10Service();
        const decoded = adminSep10Service.verifyToken(bearerToken);
        if (decoded.sub) {
          (req as AuthRequest).user = {
            id: decoded.sub,
            role: "admin",
            stellarPublicKey: decoded.sub,
          };
          return next();
        }
      } catch {
        // SEP-10 verification also failed
      }
    }

    return res.status(401).json({
      error: "Unauthorized",
      message: "Invalid or expired bearer token",
    });
  }

  return res.status(401).json({
    error: "Unauthorized",
    message: "Valid administrative API key or bearer token required",
  });
};

/**
 * Middleware to require an administrative role.
 * Must run after `requireAuth` (or `authenticateToken`) has populated `req.user`.
 * Allows users whose role is `admin` or `superadmin`.
 */
export const requireAdmin = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const role = (req as AuthRequest).user?.role ?? req.userRole;

  if (!role) {
    return res.status(401).json({
      error: "Unauthorized",
      message: "Authentication required",
    });
  }

  if (role !== "admin" && role !== "superadmin") {
    return res.status(403).json({
      error: "Forbidden",
      message: "Administrative privileges required",
    });
  }

  return next();
};

/**
 * Middleware to require a specific permission.
 * Must run after `requireAuth` (or `authenticateToken`) has populated `req.user`.
 *
 * Resolution order:
 *  1. Explicit `req.userPermissions` (set by upstream middleware).
 *  2. API key permission bitmask (`req.apiKeyPermissions`) — FULL_ACCESS bypasses.
 *  3. Role-based fallback: `admin`/`superadmin` are granted all permissions.
 */
export const requirePermission = (permission: string) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    const role = (req as AuthRequest).user?.role ?? req.userRole;

    if (!role) {
      return res.status(401).json({
        error: "Unauthorized",
        message: "Authentication required",
      });
    }

    // Enforce read-only impersonation at the RBAC decision point as well,
    // so mutations are blocked even if the auth middleware was bypassed.
    if (
      !SAFE_IMPERSONATION_METHODS.has(req.method.toUpperCase()) &&
      (await isReadOnlyImpersonation(req))
    ) {
      if (req.jwtUser) {
        logImpersonationEvent("IMPERSONATION_MUTATION_BLOCKED", req, req.jwtUser);
      }
      return res.status(403).json({
        error: "Impersonation session is read-only",
        message: "Mutations are disabled while impersonating a user",
      });
    }

    if (role === "admin" || role === "superadmin") {
      return next();
    }

    const explicit = req.userPermissions;
    if (Array.isArray(explicit) && explicit.includes(permission)) {
      return next();
    }

    const apiKeyPermissions = (req as any).apiKeyPermissions;
    if (
      typeof apiKeyPermissions === "number" &&
      (apiKeyPermissions & ScopeGroup.FULL_ACCESS) === ScopeGroup.FULL_ACCESS
    ) {
      return next();
    }

    return res.status(403).json({
      error: "Forbidden",
      message: `Missing required permission: ${permission}`,
    });
  };
};

/**
 * JWT Authentication middleware that verifies JWT tokens
 * and attaches user information to the request object
 * Includes IP geofencing validation for operational regions
 * and account status enforcement
 */
export async function authenticateToken(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(" ")[1]; // Bearer TOKEN

  if (!token) {
    res.status(401).json({
      error: "Access denied",
      message: "No token provided",
    });
    return;
  }

  try {
    const decoded = await verifyTokenStateful(
      token,
      createSessionBinding(req.header("X-Device-ID"), req.get("user-agent")),
    );
    if (rejectMutationDuringImpersonation(req, res, decoded)) {
      return;
    }

    // IP Geofencing validation
    const geoAccess = await e

/* … truncated 1926 chars — edit only what you need near the top … */
