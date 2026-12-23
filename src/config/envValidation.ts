/**
 * Startup environment validation (#1083): fail fast with a clear
 * message when required variables are missing in production, instead
 * of booting with a broken configuration.
 */

export interface EnvironmentValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): EnvironmentValidationResult {
  const errors: string[] = [];
  const isProduction = env.NODE_ENV === "production";

  if (isProduction) {
    if (!env.DATABASE_URL && !env.DB_URL) {
      errors.push("DATABASE_URL (or DB_URL) is required in production");
    }
    if (!env.JWT_SECRET) {
      errors.push("JWT_SECRET is required in production");
    } else if (env.JWT_SECRET.length < 32) {
      errors.push("JWT_SECRET must be at least 32 characters in production");
    }
    if (!env.SESSION_SECRET) {
      errors.push("SESSION_SECRET is required in production");
    }
    if (!env.REDIS_URL) {
      errors.push("REDIS_URL is required in production");
    }
  }

  return { valid: errors.length === 0, errors };
}

export function assertValidEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const result = validateEnvironment(env);
  if (!result.valid) {
    throw new Error(
      `Environment validation failed:\n${result.errors.map((e) => `  - ${e}`).join("\n")}`,
    );
  }
}

export function validateEnvironmentOrExit(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const result = validateEnvironment(env);
  if (!result.valid) {
    console.error(
      `[env] Startup validation failed:\n${result.errors.map((e) => `  - ${e}`).join("\n")}\nPlease set these variables in your environment (or .env file) and restart.`,
    );
    process.exit(1);
  }
}
