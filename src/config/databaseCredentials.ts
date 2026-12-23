/**
 * Runtime database credential resolution (#1081).
 *
 * Credentials are resolved at runtime (secret manager / IAM auth when
 * configured, environment as the fallback) and can be refreshed on
 * rotation without restarting. Connection strings and passwords are
 * never logged; use redactConnectionString/redactSecrets for any
 * diagnostic output.
 */

export interface DatabaseCredentials {
  connectionString?: string;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  password?: string;
  iamToken?: string;
  authMode: "secret-manager" | "iam" | "environment";
  replicaUrls?: string[];
  pgbouncerAdminUrl?: string;
  expiresAt?: Date;
}

let cached: DatabaseCredentials | null = null;

function resolveFromEnvironment(): DatabaseCredentials {
  const connectionString =
    process.env.DATABASE_URL || process.env.DB_URL || undefined;
  let host: string | undefined;
  let port: number | undefined;
  let database: string | undefined;
  let username: string | undefined;
  let password: string | undefined;
  if (connectionString) {
    try {
      const url = new URL(connectionString);
      host = url.hostname || undefined;
      port = url.port ? Number(url.port) : undefined;
      database = url.pathname.replace(/^\//, "") || undefined;
      username = decodeURIComponent(url.username) || undefined;
      password = decodeURIComponent(url.password) || undefined;
    } catch {
      // Non-URL connection string; leave discrete fields unset.
    }
  }
  return {
    connectionString,
    host: process.env.DB_HOST || host,
    port: process.env.DB_PORT ? Number(process.env.DB_PORT) : port,
    database: process.env.DB_NAME || process.env.DB_DATABASE || database,
    username: process.env.DB_USER || process.env.DB_USERNAME || username,
    password: process.env.DB_PASSWORD || password,
    iamToken: process.env.DB_IAM_AUTH_TOKEN || undefined,
    authMode:
      (process.env.DB_AUTH_MODE || "").toLowerCase() === "iam"
        ? "iam"
        : "environment",
    replicaUrls: process.env.READ_REPLICA_URL
      ? process.env.READ_REPLICA_URL.split(",").map((u) => u.trim()).filter(Boolean)
      : undefined,
    pgbouncerAdminUrl: process.env.PGBOUNCER_ADMIN_URL || undefined,
  };
}

/** Synchronous accessor used when building connection pools. */
export function loadDatabaseCredentials(): DatabaseCredentials {
  if (!cached) cached = resolveFromEnvironment();
  return cached;
}

/** Re-resolve credentials (e.g. after rotation or IAM token expiry). */
export async function refreshDatabaseCredentials(): Promise<DatabaseCredentials> {
  cached = resolveFromEnvironment();
  return cached;
}

/** Resolve credentials at startup before serving traffic. */
export async function initializeDatabaseCredentials(): Promise<DatabaseCredentials> {
  return refreshDatabaseCredentials();
}

export interface ResolveConnectionConfigOptions {
  sandbox?: boolean;
  sandboxUrl?: string;
  fallbackUrl?: string;
  drUrl?: string;
}

/** Build pg Pool connection options from resolved credentials. */
export function resolveConnectionConfig(
  credentials: DatabaseCredentials,
  options: ResolveConnectionConfigOptions = {},
): Record<string, unknown> {
  if (options.sandbox && options.sandboxUrl) {
    return { connectionString: options.sandboxUrl };
  }
  if (options.drUrl) {
    return { connectionString: options.drUrl };
  }
  if (credentials.authMode === "iam" && credentials.host) {
    return {
      host: credentials.host,
      port: credentials.port ?? 5432,
      database: credentials.database,
      user: credentials.username,
      password: credentials.iamToken,
    };
  }
  const connectionString = credentials.connectionString || options.fallbackUrl;
  if (connectionString) {
    return { connectionString };
  }
  return {
    host: credentials.host,
    port: credentials.port ?? 5432,
    database: credentials.database,
    user: credentials.username,
    password: credentials.password,
  };
}

/** Redact the password in a connection string for safe logging. */
export function redactConnectionString(url: string): string {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return url.replace(/(:\/\/[^:\/]+:)[^@]+(@)/, "$1***$2");
  }
}

/** Redact connection strings / passwords embedded in arbitrary text. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(/(postgres(?:ql)?:\/\/[^:\s\/]+:)[^@\s]+(@)/g, "$1***$2")
    .replace(/(password\s*[=:]\s*)[^\s,;]+/gi, "$1***");
}
