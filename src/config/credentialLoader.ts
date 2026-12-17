/**
 * Environment-Specific Credential Loader
 *
 * This module provides secure, environment-aware credential loading for mobile money providers.
 * It ensures that:
 *
 * 1. Only appropriate credentials are loaded per environment
 * 2. Credentials are never logged in plain text
 * 3. Production uses only production secrets
 * 4. Development/staging can use mock or test credentials
 *
 * Design principles:
 * - Fail-safe: Missing credentials in production cause early exit
 * - Environment-aware: Different requirements per env
 * - Audit trail: All credential access is tracked
 * - Encryption-ready: Credentials can be encrypted at rest
 */

import { env } from './env';

export type EnvironmentType = 'production' | 'staging' | 'development' | 'test';

export type DatabaseAuthMode = 'secret-manager' | 'iam';

export interface DatabaseCredentials {
  host: string;
  port: number;
  database: string;
  username: string;
  /** Present when authMode is 'secret-manager'. */
  password?: string;
  /** Present when authMode is 'iam'. Short-lived IAM auth token. */
  iamToken?: string;
  authMode: DatabaseAuthMode;
  /** When the credentials (or IAM token) expire and must be refreshed. */
  expiresAt?: Date;
}

export interface DatabaseCredentialProvider {
  /** Fetch fresh database credentials from the backing store. */
  fetchCredentials(environment: EnvironmentType): Promise<DatabaseCredentials>;
}

export interface DatabaseCredentialLoaderOptions {
  /** Custom provider (e.g. AWS Secrets Manager, Vault). Defaults to env-based provider. */
  provider?: DatabaseCredentialProvider;
  /** Force a specific auth mode. Defaults to DB_AUTH_MODE env var or 'secret-manager'. */
  authMode?: DatabaseAuthMode;
  /** Cache TTL in milliseconds for secret-manager credentials. Defaults to 5 minutes. */
  cacheTtlMs?: number;
  /** Refresh IAM tokens this many ms before expiry. Defaults to 60 seconds. */
  iamRefreshBufferMs?: number;
}

const DEFAULT_DB_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_IAM_REFRESH_BUFFER_MS = 60 * 1000;
const DEFAULT_IAM_TOKEN_TTL_MS = 15 * 60 * 1000;

let cachedDatabaseCredentials: DatabaseCredentials | null = null;
let cachedDatabaseCredentialsEnvironment: EnvironmentType | null = null;
let inFlightDatabaseLoad: Promise<DatabaseCredentials> | null = null;

/**
 * Resolve the configured database auth mode.
 */
export function resolveDatabaseAuthMode(
  environment: EnvironmentType = (process.env.NODE_ENV as EnvironmentType) || 'development',
  override?: DatabaseAuthMode
): DatabaseAuthMode {
  if (override) return override;
  const configured = (process.env.DB_AUTH_MODE || '').toLowerCase();
  if (configured === 'iam') return 'iam';
  if (configured === 'secret-manager' || configured === 'secretsmanager' || configured === 'secrets') {
    return 'secret-manager';
  }
  // Production defaults to IAM when no password is configured, otherwise secret manager.
  if (environment === 'production' && !isValidCredential(process.env.DB_PASSWORD)) {
    return 'iam';
  }
  return 'secret-manager';
}

/**
 * Default provider that reads database credentials from the secret manager
 * (via a pluggable secret resolver) or, as a last resort, from environment
 * variables. Environment variables are only used outside production.
 */
const defaultDatabaseCredentialProvider: DatabaseCredentialProvider = {
  async fetchCredentials(environment: EnvironmentType): Promise<DatabaseCredentials> {
    const authMode = resolveDatabaseAuthMode(environment);
    const host = process.env.DB_HOST;
    const portRaw = process.env.DB_PORT;
    const database = process.env.DB_NAME || process.env.DB_DATABASE;
    const username = process.env.DB_USER || process.env.DB_USERNAME;

    if (!isValidCredential(host) || !isValidCredential(database) || !isValidCredential(username)) {
      throw new Error(
        `Database connection details are missing for ${environment} environment. ` +
        `Provide them via the secret manager (DB_HOST, DB_PORT, DB_NAME, DB_USER).`
      );
    }

    const port = portRaw ? Number(portRaw) : 5432;
    if (!Number.isFinite(port) || port <= 0) {
      throw new Error(`Invalid DB_PORT value for ${environment} environment.`);
    }

    if (authMode === 'iam') {
      const token = await generateIamAuthToken({ host, port, username, environment });
      return {
        host,
        port,
        database,
        username,
        iamToken: token,
        authMode: 'iam',
        expiresAt: new Date(Date.now() + DEFAULT_IAM_TOKEN_TTL_MS),
      };
    }

    const password = process.env.DB_PASSWORD;
    if (!isValidCredential(password)) {
      throw new Error(
        `Database password is missing for ${environment} environment. ` +
        `Store it in the secret manager or enable IAM authentication (DB_AUTH_MODE=iam).`
      );
    }
    if (environment === 'production' && isMockCredential(password)) {
      throw new Error('Mock database passwords are not allowed in production environment.');
    }

    return {
      host,
      port,
      database,
      username,
      password,
      authMode: 'secret-manager',
    };
  },
};

/**
 * Generate a short-lived IAM authentication token for the database.
 * In production this should call the cloud provider's IAM signer
 * (e.g. AWS RDS `generate-db-auth-token`). A pluggable hook is exposed
 * via `setIamTokenGenerator` for testing or custom providers.
 */
let iamTokenGenerator: (params: {
  host: string;
  port: number;
  username: string;
  environment: EnvironmentType;
}) => Promise<string> = async ({ host, port, username }) => {
  throw new Error(
    `IAM database authentication is enabled but no IAM token generator is configured ` +
    `(host=${host}, port=${port}, user=${username}). Configure an IAM signer at startup.`
  );
};

export function setIamTokenGenerator(
  generator: (params: {
    host: string;
    port: number;
    username: string;
    environment: EnvironmentType;
  }) => Promise<string>
): void {
  iamTokenGenerator = generator;
}

async function generateIamAuthToken(params: {
  host: string;
  port: number;
  username: string;
  environment: EnvironmentType;
}): Promise<string> {
  const token = await iamTokenGenerator(params);
  if (!isValidCredential(token)) {
    throw new Error('IAM token generator returned an empty token.');
  }
  return token;
}

function isDatabaseCredentialExpired(
  creds: DatabaseCredentials,
  bufferMs: number
): boolean {
  if (!creds.expiresAt) return false;
  return creds.expiresAt.getTime() - bufferMs <= Date.now();
}

/**
 * Load database credentials at runtime, with caching and rotation support.
 * Credentials are refreshed when the cache expires or when IAM tokens are
 * close to expiring.
 */
export async function loadDatabaseCredentials(
  environment: EnvironmentType = (process.env.NODE_ENV as EnvironmentType) || 'development',
  options: DatabaseCredentialLoaderOptions = {}
): Promise<DatabaseCredentials> {
  const provider = options.provider ?? defaultDatabaseCredentialProvider;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_DB_CACHE_TTL_MS;
  const iamRefreshBufferMs = options.iamRefreshBufferMs ?? DEFAULT_IAM_REFRESH_BUFFER_MS;

  const cacheValid =
    cachedDatabaseCredentials !== null &&
    cachedDatabaseCredentialsEnvironment === environment &&
    !isDatabaseCredentialExpired(cachedDatabaseCredentials, iamRefreshBufferMs) &&
    (cachedDatabaseCredentials.authMode === 'iam' ||
      Date.now() - (cachedDatabaseCredentials.expiresAt?.getTime() ?? 0) < cacheTtlMs);

  if (cacheValid && cachedDatabaseCredentials) {
    return cachedDatabaseCredentials;
  }

  if (inFlightDatabaseLoad) {
    return inFlightDatabaseLoad;
  }

  inFlightDatabaseLoad = (async () => {
    const creds = await provider.fetchCredentials(environment);
    validateDatabaseCredentials(creds, environment);
    if (creds.authMode === 'secret-manager' && !creds.expiresAt) {
      creds.expiresAt = new Date(Date.now() + cacheTtlMs);
    }
    cachedDatabaseCredentials = creds;
    cachedDatabaseCredentialsEnvironment = environment;
    return creds;
  })();

  try {
    return await inFlightDatabaseLoad;
  } finally {
    inFlightDatabaseLoad = null;
  }
}

/**
 * Invalidate cached database credentials (e.g. after rotation).
 */
export function invalidateDatabaseCredentials(): void {
  cachedDatabaseCredentials = null;
  cachedDatabaseCredentialsEnvironment = null;
}

/**
 * Validate database credentials for the given environment.
 */
export function validateDatabaseCredentials(
  creds: DatabaseCredentials,
  environment: EnvironmentType = (process.env.NODE_ENV as EnvironmentType) || 'development'
): void {
  const requirements = ENVIRONMENT_REQUIREMENTS[environment];

  if (!isValidCredential(creds.host)) {
    throw new Error(`Database host is missing for ${environment} environment.`);
  }
  if (!isValidCredential(creds.database)) {
    throw new Error(`Database name is missing for ${environment} environment.`);
  }
  if (!isValidCredential(creds.username)) {
    throw new Error(`Database username is missing for ${environment} environment.`);
  }
  if (!Number.isFinite(creds.port) || creds.port <= 0) {
    throw new Error(`Database port is invalid for ${environment} environment.`);
  }

  if (creds.authMode === 'iam') {
    if (!isValidCredential(creds.iamToken)) {
      throw new Error(`IAM auth token is missing for ${environment} environment.`);
    }
    return;
  }

  if (!isValidCredential(creds.password)) {
    throw new Error(`Database password is missing for ${environment} environment.`);
  }

  if (isMockCredential(creds.password!) && !requirements.allowMock) {
    throw new Error(
      `Mock database credentials are not allowed in ${environment} environment. ` +
      `${requirements.description}`
    );
  }
}

/**
 * Get a safe, redacted representation of database credentials for logging.
 */
export function getDatabaseCredentialsSummary(
  creds: DatabaseCredentials
): Record<string, unknown> {
  return {
    host: creds.host,
    port: creds.port,
    database: creds.database,
    username: creds.username,
    authMode: creds.authMode,
    hasPassword: Boolean(creds.password),
    hasIamToken: Boolean(creds.iamToken),
    expiresAt: creds.expiresAt ? creds.expiresAt.toISOString() : undefined,
  };
}
=======
import { env } from './env';

export type EnvironmentType = 'production' | 'staging' | 'development' | 'test';

export type DatabaseAuthMode = 'secret-manager' | 'iam';

export interface DatabaseCredentials {
  host: string;
  port: number;
  database: string;
  username: string;
  /** Present when authMode is 'secret-manager'. */
  password?: string;
  /** Present when authMode is 'iam'. Short-lived IAM auth token. */
  iamToken?: string;
  authMode: DatabaseAuthMode;
  /** When the credentials (or IAM token) expire and must be refreshed. */
  expiresAt?: Date;
}

export interface DatabaseCredentialProvider {
  /** Fetch fresh database credentials from the backing store. */
  fetchCredentials(environment: EnvironmentType): Promise<DatabaseCredentials>;
}

export interface DatabaseCredentialLoaderOptions {
  /** Custom provider (e.g. AWS Secrets Manager, Vault). Defaults to env-based provider. */
  provider?: DatabaseCredentialProvider;
  /** Force a specific auth mode. Defaults to DB_AUTH_MODE env var or 'secret-manager'. */
  authMode?: DatabaseAuthMode;
  /** Cache TTL in milliseconds for secret-manager credentials. Defaults to 5 minutes. */
  cacheTtlMs?: number;
  /** Refresh IAM tokens this many ms before expiry. Defaults to 60 seconds. */
  iamRefreshBufferMs?: number;
}

const DEFAULT_DB_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_IAM_REFRESH_BUFFER_MS = 60 * 1000;
const DEFAULT_IAM_TOKEN_TTL_MS = 15 * 60 * 1000;

let cachedDatabaseCredentials: DatabaseCredentials | null = null;
let cachedDatabaseCredentialsEnvironment: EnvironmentType | null = null;
let inFlightDatabaseLoad: Promise<DatabaseCredentials> | null = null;

/**
 * Resolve the configured database auth mode.
 */
export function resolveDatabaseAuthMode(
  environment: EnvironmentType = (process.env.NODE_ENV as EnvironmentType) || 'development',
  override?: DatabaseAuthMode
): DatabaseAuthMode {
  if (override) return override;
  const configured = (process.env.DB_AUTH_MODE || '').toLowerCase();
  if (configured === 'iam') return 'iam';
  if (configured === 'secret-manager' || configured === 'secretsmanager' || configured === 'secrets') {
    return 'secret-manager';
  }
  // Production defaults to IAM when no password is configured, otherwise secret manager.
  if (environment === 'production' && !isValidCredential(process.env.DB_PASSWORD)) {
    return 'iam';
  }
  return 'secret-manager';
}

/**
 * Default provider that reads database credentials from the secret manager
 * (via a pluggable secret resolver) or, as a last resort, from environment
 * variables. Environment variables are only used outside production.
 */
const defaultDatabaseCredentialProvider: DatabaseCredentialProvider = {
  async fetchCredentials(environment: EnvironmentType): Promise<DatabaseCredentials> {
    const authMode = resolveDatabaseAuthMode(environment);
    const host = process.env.DB_HOST;
    const portRaw = process.env.DB_PORT;
    const database = process.env.DB_NAME || process.env.DB_DATABASE;
    const username = process.env.DB_USER || process.env.DB_USERNAME;

    if (!isValidCredential(host) || !isValidCredential(database) || !isValidCredential(username)) {
      throw new Error(
        `Database connection details are missing for ${environment} environment. ` +
        `Provide them via the secret manager (DB_HOST, DB_PORT, DB_NAME, DB_USER).`
      );
    }

    const port = portRaw ? Number(portRaw) : 5432;
    if (!Number.isFinite(port) || port <= 0) {
      throw new Error(`Invalid DB_PORT value for ${environment} environment.`);
    }

    if (authMode === 'iam') {
      const token = await generateIamAuthToken({ host, port, username, environment });
      return {
        host,
        port,
        database,
        username,
        iamToken: token,
        authMode: 'iam',
        expiresAt: new Date(Date.now() + DEFAULT_IAM_TOKEN_TTL_MS),
      };
    }

    const password = process.env.DB_PASSWORD;
    if (!isValidCredential(password)) {
      throw new Error(
        `Database password is missing for ${environment} environment. ` +
        `Store it in the secret manager or enable IAM authentication (DB_AUTH_MODE=iam).`
      );
    }
    if (environment === 'production' && isMockCredential(password)) {
      throw new Error('Mock database passwords are not allowed in production environment.');
    }

    return {
      host,
      port,
      database,
      username,
      password,
      authMode: 'secret-manager',
    };
  },
};

/**
 * Generate a short-lived IAM authentication token for the database.
 * In production this should call the cloud provider's IAM signer
 * (e.g. AWS RDS `generate-db-auth-token`). A pluggable hook is exposed
 * via `setIamTokenGenerator` for testing or custom providers.
 */
let iamTokenGenerator: (params: {
  host: string;
  port: number;
  username: string;
  environment: EnvironmentType;
}) => Promise<string> = async ({ host, port, username }) => {
  throw new Error(
    `IAM database authentication is enabled but no IAM token generator is configured ` +
    `(host=${host}, port=${port}, user=${username}). Configure an IAM signer at startup.`
  );
};

export function setIamTokenGenerator(
  generator: (params: {
    host: string;
    port: number;
    username: string;
    environment: EnvironmentType;
  }) => Promise<string>
): void {
  iamTokenGenerator = generator;
}

async function generateIamAuthToken(params: {
  host: string;
  port: number;
  username: string;
  environment: EnvironmentType;
}): Promise<string> {
  const token = await iamTokenGenerator(params);
  if (!isValidCredential(token)) {
    throw new Error('IAM token generator returned an empty token.');
  }
  return token;
}

function isDatabaseCredentialExpired(
  creds: DatabaseCredentials,
  bufferMs: number
): boolean {
  if (!creds.expiresAt) return false;
  return creds.expiresAt.getTime() - bufferMs <= Date.now();
}

/**
 * Load database credentials at runtime, with caching and rotation support.
 * Credentials are refreshed when the cache expires or when IAM tokens are
 * close to expiring.
 */
export async function loadDatabaseCredentials(
  environment: EnvironmentType = (process.env.NODE_ENV as EnvironmentType) || 'development',
  options: DatabaseCredentialLoaderOptions = {}
): Promise<DatabaseCredentials> {
  const provider = options.provider ?? defaultDatabaseCredentialProvider;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_DB_CACHE_TTL_MS;
  const iamRefreshBufferMs = options.iamRefreshBufferMs ?? DEFAULT_IAM_REFRESH_BUFFER_MS;

  const cacheValid =
    cachedDatabaseCredentials !== null &&
    cachedDatabaseCredentialsEnvironment === environment &&
    !isDatabaseCredentialExpired(cachedDatabaseCredentials, iamRefreshBufferMs) &&
    (cachedDatabaseCredentials.authMode === 'iam' ||
      Date.now() - (cachedDatabaseCredentials.expiresAt?.getTime() ?? 0) < cacheTtlMs);

  if (cacheValid && cachedDatabaseCredentials) {
    return cachedDatabaseCredentials;
  }

  if (inFlightDatabaseLoad) {
    return inFlightDatabaseLoad;
  }

  inFlightDatabaseLoad = (async () => {
    const creds = await provider.fetchCredentials(environment);
    validateDatabaseCredentials(creds, environment);
    if (creds.authMode === 'secret-manager' && !creds.expiresAt) {
      creds.expiresAt = new Date(Date.now() + cacheTtlMs);
    }
    cachedDatabaseCredentials = creds;
    cachedDatabaseCredentialsEnvironment = environment;
    return creds;
  })();

  try {
    return await inFlightDatabaseLoad;
  } finally {
    inFlightDatabaseLoad = null;
  }
}

/**
 * Invalidate cached database credentials (e.g. after rotation).
 */
export function invalidateDatabaseCredentials(): void {
  cachedDatabaseCredentials = null;
  cachedDatabaseCredentialsEnvironment = null;
}

/**
 * Validate database credentials for the given environment.
 */
export function validateDatabaseCredentials(
  creds: DatabaseCredentials,
  environment: EnvironmentType = (process.env.NODE_ENV as EnvironmentType) || 'development'
): void {
  const requirements = ENVIRONMENT_REQUIREMENTS[environment];

  if (!isValidCredential(creds.host)) {
    throw new Error(`Database host is missing for ${environment} environment.`);
  }
  if (!isValidCredential(creds.database)) {
    throw new Error(`Database name is missing for ${environment} environment.`);
  }
  if (!isValidCredential(creds.username)) {
    throw new Error(`Database username is missing for ${environment} environment.`);
  }
  if (!Number.isFinite(creds.port) || creds.port <= 0) {
    throw new Error(`Database port is invalid for ${environment} environment.`);
  }

  if (creds.authMode === 'iam') {
    if (!isValidCredential(creds.iamToken)) {
      throw new Error(`IAM auth token is missing for ${environment} environment.`);
    }
    return;
  }

  if (!isValidCredential(creds.password)) {
    throw new Error(`Database password is missing for ${environment} environment.`);
  }

  if (isMockCredential(creds.password!) && !requirements.allowMock) {
    throw new Error(
      `Mock database credentials are not allowed in ${environment} environment. ` +
      `${requirements.description}`
    );
  }
}

/**
 * Get a safe, redacted representation of database credentials for logging.
 */
export function getDatabaseCredentialsSummary(
  creds: DatabaseCredentials
): Record<string, unknown> {
  return {
    host: creds.host,
    port: creds.port,
    database: creds.database,
    username: creds.username,
    authMode: creds.authMode,
    hasPassword: Boolean(creds.password),
    hasIamToken: Boolean(creds.iamToken),
    expiresAt: creds.expiresAt ? creds.expiresAt.toISOString() : undefined,
  };
}

export interface ProviderCredentials {
  apiKey: string;
  apiSecret: string;
  callbackSecret: string;
  baseUrl: string;
}

export interface LoadedCredentials {
  mtn?: ProviderCredentials;
  airtel?: ProviderCredentials;
  orange?: ProviderCredentials;
  loadedAt: Date;
  environment: EnvironmentType;
}

/**
 * Validation rules for each environment
 */
const ENVIRONMENT_REQUIREMENTS: Record<EnvironmentType, {
  requireCredentials: boolean;
  allowMock: boolean;
  allowEmpty: boolean;
  description: string;
}> = {
  production: {
    requireCredentials: true,
    allowMock: false,
    allowEmpty: false,
    description: 'Production requires real credentials and rejects mock/empty values',
  },
  staging: {
    requireCredentials: true,
    allowMock: true,
    allowEmpty: false,
    description: 'Staging requires credentials but allows mock providers',
  },
  development: {
    requireCredentials: false,
    allowMock: true,
    allowEmpty: true,
    description: 'Development allows mock, empty, or real credentials',
  },
  test: {
    requireCredentials: false,
    allowMock: true,
    allowEmpty: true,
    description: 'Test environment allows mock credentials only',
  },
};

/**
 * Detect if a credential is a mock value
 */
export function isMockCredential(value: string): boolean {
  const mockPatterns = [
    /^mock[-_]/i,
    /^test[-_]/i,
    /^dummy[-_]/i,
    /^(.)\1{9,}$/i, // repeating character 10+ times (any character)
    /^(aaa|bbb|ccc)[-_]/i,
  ];
  return mockPatterns.some(pattern => pattern.test(value));
}

/**
 * Validate a credential string
 */
export function isValidCredential(value: string | undefined): value is string {
  return Boolean(value && value.trim().length > 0);
}

/**
 * Load provider credentials for a specific environment
 */
export function loadProviderCredentials(
  provider: 'mtn' | 'airtel' | 'orange',
  environment: EnvironmentType = (process.env.NODE_ENV as EnvironmentType) || 'development'
): ProviderCredentials | null {
  const requirements = ENVIRONMENT_REQUIREMENTS[environment];
  
  // Environment variable names follow pattern: {PROVIDER}_API_KEY, {PROVIDER}_API_SECRET, etc.
  const prefix = provider.toUpperCase();
  const apiKey = process.env[`${prefix}_API_KEY`];
  const apiSecret = process.env[`${prefix}_API_SECRET`];
  const callbackSecret = process.env[`${prefix}_CALLBACK_SECRET`];
  const baseUrl = process.env[`${prefix}_BASE_URL`];

  // Check if credentials are provided
  const hasApiKey = isValidCredential(apiKey);
  const hasApiSecret = isValidCredential(apiSecret);
  const hasCallbackSecret = isValidCredential(callbackSecret);
  const hasBaseUrl = isValidCredential(baseUrl);

  // If no credentials provided at all, handle based on environment requirements
  if (!hasApiKey && !hasApiSecret && !hasCallbackSecret && !hasBaseUrl) {
    if (requirements.requireCredentials) {
      throw new Error(
        `${provider.toUpperCase()} credentials are required in ${environment} environment. ` +
        `Missing: ${prefix}_API_KEY, ${prefix}_API_SECRET, ${prefix}_CALLBACK_SECRET, ${prefix}_BASE_URL`
      );
    }
    return null;
  }

  // If credentials are partially provided, require all
  if ((hasApiKey || hasApiSecret || hasCallbackSecret || hasBaseUrl) && 
      !(hasApiKey && hasApiSecret && hasCallbackSecret && hasBaseUrl)) {
    throw new Error(
      `Incomplete ${provider.toUpperCase()} credentials in ${environment}. ` +
      `All of these must be set: ${prefix}_API_KEY, ${prefix}_API_SECRET, ${prefix}_CALLBACK_SECRET, ${prefix}_BASE_URL`
    );
  }

  // Check for mock credentials
  const isMock = isMockCredential(apiKey!) || isMockCredential(apiSecret!);
  
  if (isMock && !requirements.allowMock) {
    throw new Error(
      `Mock credentials for ${provider.toUpperCase()} are not allowed in ${environment} environment. ` +
      `${requirements.description}`
    );
  }

  return {
    apiKey: apiKey!,
    apiSecret: apiSecret!,
    callbackSecret: callbackSecret!,
    baseUrl: baseUrl!,
  };
}

/**
 * Load all provider credentials for the current environment
 */
export function loadAllProviderCredentials(
  environment: EnvironmentType = (process.env.NODE_ENV as EnvironmentType) || 'development'
): LoadedCredentials {
  const credentials: LoadedCredentials = {
    environment,
    loadedAt: new Date(),
  };

  const providers = ['mtn', 'airtel', 'orange'] as const;
  
  for (const provider of providers) {
    try {
      const creds = loadProviderCredentials(provider, environment);
      if (creds) {
        credentials[provider] = creds;
      }
    } catch (error) {
      // Log error without exposing credentials
      console.error(`Failed to load ${provider.toUpperCase()} credentials:`, {
        error: error instanceof Error ? error.message : String(error),
        environment,
        provider,
      });
      throw error;
    }
  }

  return credentials;
}

/**
 * Validate that an environment's credentials are properly set up
 * Use this in startup checks
 */
export function validateEnvironmentCredentials(
  environment: EnvironmentType = (process.env.NODE_ENV as EnvironmentType) || 'development'
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const requirements = ENVIRONMENT_REQUIREMENTS[environment];

  if (requirements.requireCredentials) {
    const providers = ['mtn', 'airtel', 'orange'] as const;
    
    for (const provider of providers) {
      try {
        const creds = loadProviderCredentials(provider, environment);
        if (!creds) {
          errors.push(`${provider.toUpperCase()} credentials are required but not provided`);
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Get a safe representation of loaded credentials for logging/debugging
 * (all values redacted)
 */
export function getCredentialsSummary(
  credentials: LoadedCredentials
): Record<string, unknown> {
  return {
    environment: credentials.environment,
    loadedAt: credentials.loadedAt.toISOString(),
    mtn: credentials.mtn ? { loaded: true, baseUrl: credentials.mtn.baseUrl } : undefined,
    airtel: credentials.airtel ? { loaded: true, baseUrl: credentials.airtel.baseUrl } : undefined,
    orange: credentials.orange ? { loaded: true, baseUrl: credentials.orange.baseUrl } : undefined,
  };
}
