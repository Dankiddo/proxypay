/**
 * Environment-aware database credential access for environment config
 * modules. Values are injected at runtime (secret manager / IAM auth /
 * environment); configuration files never contain static passwords.
 */

export interface DatabaseCredentials {
  url: string;
  username?: string;
  password?: string;
  iamAuth?: boolean;
  authMode: "secret-manager" | "iam" | "environment";
}

export function loadDatabaseCredentials(
  _environment?: string,
): DatabaseCredentials {
  const url = process.env.DB_URL || process.env.DATABASE_URL || "";
  let username: string | undefined;
  let password: string | undefined;
  if (url) {
    try {
      const parsed = new URL(url);
      username = decodeURIComponent(parsed.username) || undefined;
      password = decodeURIComponent(parsed.password) || undefined;
    } catch {
      // Leave discrete fields unset for non-URL values.
    }
  }
  const iamAuth = (process.env.DB_AUTH_MODE || "").toLowerCase() === "iam";
  return {
    url,
    username: process.env.DB_USER || process.env.DB_USERNAME || username,
    password: iamAuth ? undefined : process.env.DB_PASSWORD || password,
    iamAuth,
    authMode: iamAuth ? "iam" : "environment",
  };
}

export function getDatabaseConfig(environment?: string): DatabaseCredentials {
  return loadDatabaseCredentials(environment);
}
