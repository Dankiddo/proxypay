/**
 * Environment configuration loader (#1079): loads the JSON
 * configuration for the active environment from
 * src/config/configurations/<environment>.json, substituting
 * ${VAR} placeholders from the process environment.
 */
import fs from "fs";
import path from "path";

export interface EnvironmentSessionConfig {
  secret: string;
  cookieSecure: boolean;
  cookieSameSite: "lax" | "strict" | "none";
}

export interface LoadedEnvironmentConfig {
  environment: string;
  session: EnvironmentSessionConfig;
  [key: string]: unknown;
}

function normalizeEnvironment(nodeEnv?: string): string {
  const env = (nodeEnv || process.env.NODE_ENV || "development").toLowerCase();
  if (env === "prod") return "production";
  if (env === "stage") return "staging";
  if (env === "dev" || env === "test") return "development";
  return ["development", "staging", "production"].includes(env)
    ? env
    : "development";
}

function substitute(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, name: string) =>
      process.env[name] ?? "",
    );
  }
  if (Array.isArray(value)) return value.map(substitute);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        substitute(v),
      ]),
    );
  }
  return value;
}

export function loadEnvironmentConfig(
  nodeEnv?: string,
): LoadedEnvironmentConfig {
  const environment = normalizeEnvironment(nodeEnv);
  let fileConfig: Record<string, unknown> = {};
  try {
    const filePath = path.join(__dirname, "configurations", `${environment}.json`);
    fileConfig = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    // Missing/unreadable environment file: fall back to env-only config.
    fileConfig = {};
  }
  const resolved = substitute(fileConfig) as Record<string, unknown>;
  const security = (resolved.security ?? {}) as Record<string, unknown>;
  const cookie = (security.cookie ?? {}) as Record<string, unknown>;
  const sameSiteRaw = String(cookie.sameSite ?? "lax").toLowerCase();
  return {
    ...resolved,
    environment,
    session: {
      secret:
        process.env.SESSION_SECRET ||
        "default-secret-change-in-production",
      cookieSecure:
        typeof cookie.secure === "boolean"
          ? cookie.secure
          : environment === "production",
      cookieSameSite:
        sameSiteRaw === "strict" || sameSiteRaw === "none"
          ? (sameSiteRaw as "strict" | "none")
          : "lax",
    },
  };
}
