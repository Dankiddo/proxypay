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

/**
 * Database credentials resolved at runtime from a managed secret store.
 * Plaintext values must never be logged, serialized, or persisted.
 */
export interface DatabaseCredentials {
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

export interface SecretManagerOptions {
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
export class SecretManager {
  private readonly provider: SecretManagerProvider;
  private readonly databaseSecretKeyId: string;
  private readonly databaseSecretVersion?: string;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly iamAuthTokenGenerator?: IamAuthTokenGenerator;
  private readonly cache = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(options: SecretManagerOptions) {
    if (!options.provider) {
      throw new Error('SecretManager requires a provider');
    }
    if (!options.databaseSecretKeyId) {
      throw new Error('SecretManager requires a databaseSecretKeyId');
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
  async getDatabaseCredentials(): Promise<DatabaseCredentials> {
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

    const credentials: DatabaseCredentials = {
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
