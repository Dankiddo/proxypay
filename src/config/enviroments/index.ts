import production from "./production";
import staging from "./staging";
import development from "./development";
import { AppConfig } from "./types";

const env = process.env.NODE_ENV || "development";

let config: AppConfig;

switch (env) {
  case "production":
    config = production;
    break;
  case "staging":
    config = staging;
    break;
  default:
    config = development;
}

/**
 * Validate required fields
 */
function validateConfig(cfg: AppConfig, environment: string) {
  if (!cfg.database.url) {
    throw new Error("Database URL is required");
  }

  if (!cfg.providers.airtel.apiKey || !cfg.providers.airtel.apiSecret) {
    throw new Error("Airtel API credentials are required");
  }

  if (!cfg.redis.url) {
    throw new Error("Redis URL is required");
  }

  if (environment === "production") {
    if (!cfg.database.ssl) {
      throw new Error("Database SSL is required in production");
    }

    if (!cfg.redis.tls) {
      throw new Error("Redis TLS is required in production");
    }

    const jwtSecret = cfg.security?.jwtSecret || process.env.JWT_SECRET;
    if (!jwtSecret) {
      throw new Error("JWT secret is required in production");
    }

    if (jwtSecret.length < 32) {
      throw new Error("JWT secret must be at least 32 characters in production");
    }

    const rateLimitMax = cfg.rateLimit?.max ?? cfg.rateLimits?.global?.max;
    if (!rateLimitMax || rateLimitMax <= 0) {
      throw new Error("Rate limit configuration is required in production");
    }
  }
}

validateConfig(config, env);

/**
 * Read an environment-specific override value.
 * Looks up `process.env[key]` first, then falls back to the provided default.
 */
export function getEnvOverride<T = string>(key: string, fallback?: T): T | string | undefined {
  const value = process.env[key];
  if (value !== undefined && value !== "") {
    return value as unknown as T;
  }
  return fallback;
}

export const environment = env;

export default config;