import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';

export interface SecretReference {
  /** Opaque pointer to the managed secret store (KMS/secret manager). */
  provider: string;
  /** Key/ARN/path identifying the secret in the managed store. */
  keyId: string;
  /** Optional version for rotation tracking. */
  version?: string;
}

export interface EncryptedSecret {
  /** Ciphertext (base64) — never plaintext. */
  ciphertext: string;
  /** Initialization vector (base64). */
  iv: string;
  /** Auth tag (base64) for AES-256-GCM. */
  authTag: string;
  /** Key identifier used for encryption, for rotation. */
  keyId: string;
}

/**
 * A channel-account signing secret is persisted ONLY as a reference to the
 * managed secret store or as an encrypted value. Plaintext secrets must never
 * be written to the channel account model.
 */
export type ChannelAccountSecret = { kind: 'reference'; ref: SecretReference } | { kind: 'encrypted'; value: EncryptedSecret };

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

export interface SecretStoreConfig {
  /** Provider name, e.g. "aws-kms", "gcp-secret-manager", "vault". */
  provider: string;
  /** Base64-encoded 32-byte data-encryption key material (from KMS). */
  dataKey?: string;
  /** Salt used to derive the encryption key from dataKey. */
  salt?: string;
}

function deriveKey(config: SecretStoreConfig): Buffer {
  if (!config.dataKey) {
    throw new Error('Secret store data key is not configured');
  }
  const raw = Buffer.from(config.dataKey, 'base64');
  if (raw.length < 32) {
    throw new Error('Secret store data key must be at least 32 bytes');
  }
  const salt = config.salt ? Buffer.from(config.salt, 'base64') : Buffer.alloc(0);
  return scryptSync(raw, salt, 32);
}

/**
 * Encrypt a channel-account signing secret for at-rest persistence. The
 * returned value contains no plaintext and can be stored on the model.
 */
export function encryptChannelSecret(plaintext: string, config: SecretStoreConfig): EncryptedSecret {
  const key = deriveKey(config);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    keyId: config.provider,
  };
}

/**
 * Decrypt a previously encrypted channel-account signing secret. Only call
 * this at signing time; never log or persist the result.
 */
export function decryptChannelSecret(value: EncryptedSecret, config: SecretStoreConfig): string {
  const key = deriveKey(config);
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(value.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(value.authTag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(value.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}

/**
 * Build a reference to a secret held in the managed secret store. Prefer this
 * over persisting encrypted values when the store supports direct retrieval.
 */
export function secretReference(provider: string, keyId: string, version?: string): SecretReference {
  return { provider, keyId, version };
}

/**
 * Resolve a channel-account secret to plaintext for signing. References are
 * resolved through the injected managed-store fetcher; encrypted values are
 * decrypted locally. Plaintext is returned transiently and never persisted.
 */
export async function resolveChannelSecret(
  secret: ChannelAccountSecret,
  config: SecretStoreConfig,
  fetchFromStore: (ref: SecretReference) => Promise<string>,
): Promise<string> {
  if (secret.kind === 'reference') {
    return fetchFromStore(secret.ref);
  }
  return decryptChannelSecret(secret.value, config);
}

/**
 * Guard that rejects any attempt to persist a plaintext signing secret on a
 * channel account. Call before writing the channel account model.
 */
export function assertNoPlaintextSecret(secret: unknown): void {
  if (typeof secret === 'string' && secret.length > 0) {
    throw new Error('Refusing to persist plaintext channel-account secret; use a reference or encrypted value');
  }
}

/** A single versioned secret value held in the managed secret store. */
export interface SecretVersion {
  /** Secret name/key in the managed store. */
  name: string;
  /** Monotonically increasing version identifier. */
  version: string;
  /** Secret plaintext. Never log or persist this value. */
  value: string;
  /** ISO timestamp when this version was created. */
  createdAt: string;
  /** ISO timestamp when this version should be rotated. */
  rotateAt: string;
}

/**
 * Abstraction over a managed secret store (AWS Secrets Manager, HashiCorp
 * Vault, etc.). Implementations must never log plaintext secret values.
 */
export interface SecretManager {
  /** Retrieve the current version of a secret. */
  getSecret(name: string): Promise<SecretVersion>;
  /** Write a new version of a secret. */
  putSecret(name: string, value: string): Promise<SecretVersion>;
  /** Generate and persist a new version of a secret, returning it. */
  rotateSecret(name: string): Promise<SecretVersion>;
}

export interface SecretManagerOptions {
  /** Rotation cadence in milliseconds. Defaults to 90 days. */
  rotationIntervalMs?: number;
  /** How long before rotateAt a secret is considered "near rotation". */
  refreshWindowMs?: number;
  /** Optional generator used to produce new secret values on rotation. */
  generateValue?: (name: string) => string;
  /** Clock injection for tests. */
  now?: () => Date;
}

const DEFAULT_ROTATION_INTERVAL_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_REFRESH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function defaultGenerateValue(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Default secret manager backed by environment variables. Values are read from
 * `process.env[name]` and versioned in memory; rotations write a new in-memory
 * version (and, when possible, update `process.env` so child processes see it).
 */
export class EnvSecretManager implements SecretManager {
  private readonly versions = new Map<string, SecretVersion>();
  private readonly rotationIntervalMs: number;
  private readonly generateValue: (name: string) => string;
  private readonly now: () => Date;

  constructor(options: SecretManagerOptions = {}) {
    this.rotationIntervalMs = options.rotationIntervalMs ?? DEFAULT_ROTATION_INTERVAL_MS;
    this.generateValue = options.generateValue ?? defaultGenerateValue;
    this.now = options.now ?? (() => new Date());
  }

  async getSecret(name: string): Promise<SecretVersion> {
    const existing = this.versions.get(name);
    if (existing) {
      return existing;
    }
    const envValue = process.env[name];
    if (envValue === undefined) {
      throw new Error(`Secret "${name}" is not configured`);
    }
    const createdAt = this.now();
    const version: SecretVersion = {
      name,
      version: '1',
      value: envValue,
      createdAt: createdAt.toISOString(),
      rotateAt: new Date(createdAt.getTime() + this.rotationIntervalMs).toISOString(),
    };
    this.versions.set(name, version);
    return version;
  }

  async putSecret(name: string, value: string): Promise<SecretVersion> {
    const previous = this.versions.get(name);
    const nextVersionNumber = previous ? Number(previous.version) + 1 : 1;
    const createdAt = this.now();
    const version: SecretVersion = {
      name,
      version: String(nextVersionNumber),
      value,
      createdAt: createdAt.toISOString(),
      rotateAt: new Date(createdAt.getTime() + this.rotationIntervalMs).toISOString(),
    };
    this.versions.set(name, version);
    process.env[name] = value;
    return version;
  }

  async rotateSecret(name: string): Promise<SecretVersion> {
    return this.putSecret(name, this.generateValue(name));
  }
}

export interface SecretRotationSchedulerOptions extends SecretManagerOptions {
  /** Secret names to rotate on the cadence. */
  names: string[];
  /** Secret manager to rotate against. Defaults to an EnvSecretManager. */
  manager?: SecretManager;
  /** Optional callback invoked after each successful rotation. */
  onRotated?: (version: SecretVersion) => void | Promise<void>;
  /** Optional callback invoked when a rotation fails. */
  onError?: (name: string, error: unknown) => void;
}

/**
 * Schedules periodic rotation of a set of secrets. Rotation writes a new
 * version through the SecretManager; consumers pick it up via the accessor.
 */
export class SecretRotationScheduler {
  private readonly manager: SecretManager;
  private readonly names: string[];
  private readonly intervalMs: number;
  private readonly onRotated?: (version: SecretVersion) => void | Promise<void>;
  private readonly onError?: (name: string, error: unknown) => void;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SecretRotationSchedulerOptions) {
    this.manager = options.manager ?? new EnvSecretManager(options);
    this.names = options.names;
    this.intervalMs = options.rotationIntervalMs ?? DEFAULT_ROTATION_INTERVAL_MS;
    this.onRotated = options.onRotated;
    this.onError = options.onError;
  }

  /** Rotate every managed secret once. */
  async rotateAll(): Promise<void> {
    for (const name of this.names) {
      try {
        const version = await this.manager.rotateSecret(name);
        if (this.onRotated) {
          await this.onRotated(version);
        }
      } catch (error) {
        if (this.onError) {
          this.onError(name, error);
        }
      }
    }
  }

  /** Start the rotation cadence. Safe to call multiple times. */
  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.rotateAll();
    }, this.intervalMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  /** Stop the rotation cadence. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export interface SecretAccessorOptions extends SecretManagerOptions {
  /** Secret manager backing the accessor. Defaults to an EnvSecretManager. */
  manager?: SecretManager;
  /** How often cached secrets are refreshed in the background. */
  reloadIntervalMs?: number;
  /** Optional callback invoked when a cached secret is refreshed. */
  onReload?: (version: SecretVersion) => void | Promise<void>;
  /** Optional callback invoked when a background refresh fails. */
  onError?: (name: string, error: unknown) => void;
}

/**
 * In-memory cache of secrets that reloads periodically and on demand without
 * restarting the process. Consumers must read secrets through this accessor
 * rather than `process.env` directly.
 */
export class SecretAccessor {
  private readonly manager: SecretManager;
  private readonly refreshWindowMs: number;
  private readonly reloadIntervalMs: number;
  private readonly now: () => Date;
  private readonly onReload?: (version: SecretVersion) => void | Promise<void>;
  private readonly onError?: (name: string, error: unknown) => void;
  private readonly cache = new Map<string, SecretVersion>();
  private readonly refreshing = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SecretAccessorOptions = {}) {
    this.manager = options.manager ?? new EnvSecretManager(options);
    this.refreshWindowMs = options.refreshWindowMs ?? DEFAULT_REFRESH_WINDOW_MS;
    this.reloadIntervalMs = options.reloadIntervalMs ?? 60 * 1000;
    this.now = options.now ?? (() => new Date());
    this.onReload = options.onReload;
    this.onError = options.onError;
  }

  /** Return the cached secret value, loading it if necessary. */
  async getSecret(name: string): Promise<string> {
    let version = this.cache.get(name);
    if (!version) {
      version = await this.manager.getSecret(name);
      this.cache.set(name, version);
    } else if (this.isNearRotation(version)) {
      void this.refresh(name);
    }
    return version.value;
  }

  /** Synchronous accessor for already-cached secrets. */
  getCachedSecret(name: string): string | undefined {
    return this.cache.get(name)?.value;
  }

  /** Force a refresh of a single secret from the manager. */
  async refresh(name: string): Promise<SecretVersion | undefined> {
    if (this.refreshing.has(name)) {
      return this.cache.get(name);
    }
    this.refreshing.add(name);
    try {
      const version = await this.manager.getSecret(name);
      this.cache.set(name, version);
      if (this.onReload) {
        await this.onReload(version);
      }
      return version;
    } catch (error) {
      if (this.onError) {
        this.onError(name, error);
      }
      return this.cache.get(name);
    } finally {
      this.refreshing.delete(name);
    }
  }

  /** Refresh all currently cached secrets. */
  async refreshAll(): Promise<void> {
    const names = Array.from(this.cache.keys());
    await Promise.all(names.map((name) => this.refresh(name)));
  }

  /** Start periodic background reload of cached secrets. */
  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.refreshAll();
    }, this.reloadIntervalMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  /** Stop periodic background reload. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private isNearRotation(version: SecretVersion): boolean {
    const rotateAt = new Date(version.rotateAt).getTime();
    return this.now().getTime() >= rotateAt - this.refreshWindowMs;
  }
}

let defaultAccessor: SecretAccessor | null = null;

/** Configure the process-wide secret accessor. */
export function configureSecretAccessor(options: SecretAccessorOptions = {}): SecretAccessor {
  if (defaultAccessor) {
    defaultAccessor.stop();
  }
  defaultAccessor = new SecretAccessor(options);
  return defaultAccessor;
}

/** Return the process-wide secret accessor, creating a default one if needed. */
export function getSecretAccessor(): SecretAccessor {
  if (!defaultAccessor) {
    defaultAccessor = new SecretAccessor();
  }
  return defaultAccessor;
}

/**
 * Read a secret through the process-wide accessor. Triggers a background
 * refresh when the cached value is near its rotation window.
 */
export async function getSecret(name: string): Promise<string> {
  return getSecretAccessor().getSecret(name);
}

/**
 * Database credentials resolved at runtime from a managed secret store.
 * Plaintext values must never be logged, serialized, or persisted.
 */
export interface ManagedDatabaseCredentials {
  host: string;
  port: number;
  database: string;
  username: string;
  /** Transient password; only present when not using IAM auth. */
  password?: string;
  /** Optional SSL mode hint for the driver. */
  sslMode?: string;
}

/**
 * Provider-agnostic secret manager. Implementations wrap a concrete backend
 * (AWS Secrets Manager, GCP Secret Manager, Vault, ...) and must never log
 * secret material.
 */
export interface SecretManagerProvider {
  /** Provider name, e.g. "aws-secrets-manager", "gcp-secret-manager", "vault". */
  readonly name: string;
  /** Retrieve a secret value (string or JSON) from the managed store. */
  getSecret(keyId: string, version?: string): Promise<string>;
}

export interface DatabaseSecretManagerOptions {
  provider: SecretManagerProvider;
  /** Key/ARN/path of the database credentials secret. */
  databaseSecretKeyId: string;
  /** Optional version pin for the database credentials secret. */
  databaseSecretVersion?: string;
  /** Cache TTL in milliseconds (default 5 minutes). */
  cacheTtlMs?: number;
  /** Clock injection for testing. */
  now?: () => number;
  /** Optional IAM auth token generator (e.g. AWS RDS IAM auth). */
  iamAuthTokenGenerator?: IamAuthTokenGenerator;
}

/**
 * Generates a short-lived IAM authentication token for a database connection,
 * avoiding long-lived passwords entirely.
 */
export interface IamAuthTokenGenerator {
  /** Provider name, e.g. "aws-rds-iam". */
  readonly name: string;
  generateToken(params: { host: string; port: number; username: string }): Promise<string>;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Runtime secret manager with TTL caching and error handling. Credentials are
 * fetched from the configured provider on demand and cached in memory only.
 * Errors are sanitized so secret material is never included in messages.
 */
export class DatabaseSecretManager {
  private readonly provider: SecretManagerProvider;
  private readonly databaseSecretKeyId: string;
  private readonly databaseSecretVersion?: string;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly iamAuthTokenGenerator?: IamAuthTokenGenerator;
  private readonly cache = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(options: DatabaseSecretManagerOptions) {
    if (!options.provider) {
      throw new Error('DatabaseSecretManager requires a provider');
    }
    if (!options.databaseSecretKeyId) {
      throw new Error('DatabaseSecretManager requires a databaseSecretKeyId');
    }
    this.provider = options.provider;
    this.databaseSecretKeyId = options.databaseSecretKeyId;
    this.databaseSecretVersion = options.databaseSecretVersion;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.iamAuthTokenGenerator = options.iamAuthTokenGenerator;
  }

  /** Whether IAM-based authentication is configured for the database. */
  get supportsIamAuth(): boolean {
    return this.iamAuthTokenGenerator !== undefined;
  }

  /**
   * Fetch a raw secret from the provider with caching and de-duplicated
   * concurrent requests. Errors never include the secret value.
   */
  async getSecret(keyId: string, version?: string): Promise<string> {
    const cacheKey = `${keyId}@${version ?? 'latest'}`;
    const cached = this.cache.get(cacheKey) as CacheEntry<string> | undefined;
    if (cached && cached.expiresAt > this.now()) {
      return cached.value;
    }

    const pending = this.inFlight.get(cacheKey) as Promise<string> | undefined;
    if (pending) {
      return pending;
    }

    const request = (async () => {
      try {
        const value = await this.provider.getSecret(keyId, version);
        if (typeof value !== 'string' || value.length === 0) {
          throw new Error('Secret store returned an empty value');
        }
        this.cache.set(cacheKey, { value, expiresAt: this.now() + this.cacheTtlMs });
        return value;
      } catch (err) {
        // Sanitize: never propagate provider messages that may contain secrets.
        const reason = err instanceof Error ? err.name : 'UnknownError';
        throw new Error(
          `Failed to retrieve secret from provider "${this.provider.name}" (${reason})`,
        );
      } finally {
        this.inFlight.delete(cacheKey);
      }
    })();

    this.inFlight.set(cacheKey, request);
    return request;
  }

  /**
   * Resolve database credentials from the managed secret store. When IAM auth
   * is configured, the password is replaced by a short-lived auth token.
   */
  async getDatabaseCredentials(): Promise<ManagedDatabaseCredentials> {
    const raw = await this.getSecret(this.databaseSecretKeyId, this.databaseSecretVersion);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Database credentials secret is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Database credentials secret has an unexpected shape');
    }
    const record = parsed as Record<string, unknown>;
    const host = record.host;
    const port = record.port;
    const database = record.database;
    const username = record.username;
    if (
      typeof host !== 'string' ||
      typeof database !== 'string' ||
      typeof username !== 'string' ||
      (typeof port !== 'number' && typeof port !== 'string')
    ) {
      throw new Error('Database credentials secret is missing required fields');
    }
    const numericPort = typeof port === 'number' ? port : Number(port);
    if (!Number.isFinite(numericPort)) {
      throw new Error('Database credentials secret has an invalid port');
    }

    const credentials: ManagedDatabaseCredentials = {
      host,
      port: numericPort,
      database,
      username,
      sslMode: typeof record.sslMode === 'string' ? record.sslMode : undefined,
    };

    if (this.iamAuthTokenGenerator) {
      credentials.password = await this.generateIamAuthToken({ host, port: numericPort, username });
    } else if (typeof record.password === 'string' && record.password.length > 0) {
      credentials.password = record.password;
    } else {
      throw new Error('Database credentials secret is missing a password and IAM auth is not configured');
    }

    return credentials;
  }

  /**
   * Generate a short-lived IAM auth token for the given connection parameters.
   * Throws if IAM auth is not configured.
   */
  async generateIamAuthToken(params: {
    host: string;
    port: number;
    username: string;
  }): Promise<string> {
    if (!this.iamAuthTokenGenerator) {
      throw new Error('IAM authentication is not configured');
    }
    try {
      const token = await this.iamAuthTokenGenerator.generateToken(params);
      if (typeof token !== 'string' || token.length === 0) {
        throw new Error('IAM auth token generator returned an empty token');
      }
      return token;
    } catch (err) {
      const reason = err instanceof Error ? err.name : 'UnknownError';
      throw new Error(`Failed to generate IAM auth token (${reason})`);
    }
  }

  /** Clear all cached secrets (e.g. after rotation). */
  clearCache(): void {
    this.cache.clear();
  }
}

/**
 * In-memory provider for tests and local development. Never use in production.
 */
export function createInMemorySecretProvider(
  secrets: Record<string, string>,
  name = 'in-memory',
): SecretManagerProvider {
  return {
    name,
    async getSecret(keyId: string): Promise<string> {
      const value = secrets[keyId];
      if (value === undefined) {
        throw new Error('Secret not found');
      }
      return value;
    },
  };
}
