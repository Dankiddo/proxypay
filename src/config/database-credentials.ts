/**
 * Async database credential loading for resolved pool configuration.
 * Credentials come from the runtime environment / secret manager
 * injection; no static password is read from configuration files.
 */

export type DatabaseAuthMode = "password" | "iam";

export interface DatabaseCredentials {
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  iamAuthToken?: string;
  ssl: boolean;
  authMode: DatabaseAuthMode;
}

export async function loadDatabaseCredentials(): Promise<DatabaseCredentials> {
  const connectionString = process.env.DATABASE_URL || process.env.DB_URL;
  let host = process.env.DB_HOST;
  let port = process.env.DB_PORT ? Number(process.env.DB_PORT) : undefined;
  let database = process.env.DB_NAME || process.env.DB_DATABASE;
  let user = process.env.DB_USER || process.env.DB_USERNAME;
  let password = process.env.DB_PASSWORD;

  if (connectionString) {
    try {
      const url = new URL(connectionString);
      host = host || url.hostname;
      port = port || (url.port ? Number(url.port) : 5432);
      database = database || url.pathname.replace(/^\//, "");
      user = user || decodeURIComponent(url.username);
      password = password || decodeURIComponent(url.password) || undefined;
    } catch {
      // Fall through to discrete environment variables.
    }
  }

  if (!host || !database || !user) {
    throw new Error(
      "Database credentials are not configured (set DATABASE_URL or DB_HOST/DB_NAME/DB_USER via the secret manager).",
    );
  }

  const authMode: DatabaseAuthMode =
    (process.env.DB_AUTH_MODE || "").toLowerCase() === "iam" ? "iam" : "password";

  return {
    host,
    port: port ?? 5432,
    database,
    user,
    password: authMode === "password" ? password : undefined,
    iamAuthToken:
      authMode === "iam" ? process.env.DB_IAM_AUTH_TOKEN : undefined,
    ssl:
      process.env.NODE_ENV === "production" ||
      process.env.DB_SSL === "true",
    authMode,
  };
}
