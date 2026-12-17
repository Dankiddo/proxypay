import crypto from "crypto";
import logger from "../utils/logger";

export interface SignatureKeyVersion {
  version: number;
  secret: string;
  createdAt: Date;
  expiresAt: Date;
  status: "ACTIVE" | "ROTATING" | "DEPRECATED" | "REVOKED";
}

export interface ProviderCallbackConfig {
  providerId: string;
  activeVersion: number;
  keys: SignatureKeyVersion[];
  rotationIntervalDays: number;
  gracePeriodHours: number;
}

export class ProviderCallbackSignatureService {
  private providerConfigs: Map<string, ProviderCallbackConfig> = new Map();

  constructor() {
    // Seed initial key for providers
    this.registerProvider("momo-mtn", 90, 2);
    this.registerProvider("stellar-anchor", 60, 1);
  }

  public registerProvider(providerId: string, rotationIntervalDays: number = 90, gracePeriodHours: number = 2): ProviderCallbackConfig {
    const initialKey: SignatureKeyVersion = {
      version: 1,
      secret: crypto.randomBytes(32).toString("hex"),
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + rotationIntervalDays * 24 * 60 * 60 * 1000),
      status: "ACTIVE",
    };

    const config: ProviderCallbackConfig = {
      providerId,
      activeVersion: 1,
      keys: [initialKey],
      rotationIntervalDays,
      gracePeriodHours,
    };

    this.providerConfigs.set(providerId, config);
    return config;
  }

  /**
   * Rotate signature secret with a short grace period.
   * Keeps previous active key in "ROTATING" status during gracePeriodHours (capped at 2 hours).
   */
  public rotateSignature(providerId: string): SignatureKeyVersion {
    const config = this.providerConfigs.get(providerId);
    if (!config) throw new Error(`Provider ${providerId} not found`);

    const currentKey = config.keys.find((k) => k.version === config.activeVersion);
    if (currentKey) {
      currentKey.status = "ROTATING";
      const effectiveGraceHours = Math.min(config.gracePeriodHours, 2);
      currentKey.expiresAt = new Date(Date.now() + effectiveGraceHours * 60 * 60 * 1000);
    }

    const nextVersion = config.activeVersion + 1;
    const newKey: SignatureKeyVersion = {
      version: nextVersion,
      secret: crypto.randomBytes(32).toString("hex"),
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + config.rotationIntervalDays * 24 * 60 * 60 * 1000),
      status: "ACTIVE",
    };

    config.keys.push(newKey);
    config.activeVersion = nextVersion;

    logger.info(`[SignatureRotation] Provider ${providerId} rotated to signature version v${nextVersion}`);
    return newKey;
  }

  /**
   * Compute signature for an outgoing callback using the current active key.
   */
  public signCallback(providerId: string, payload: string): { signature: string; version: number } {
    const config = this.providerConfigs.get(providerId);
    if (!config) throw new Error(`Provider ${providerId} not found`);

    const activeKey = config.keys.find((k) => k.version === config.activeVersion);
    if (!activeKey) throw new Error(`No active signature key found for ${providerId}`);

    const hmac = crypto.createHmac("sha256", activeKey.secret);
    hmac.update(payload);
    const signature = hmac.digest("hex");

    return { signature, version: activeKey.version };
  }

  /**
   * Verify callback signature with zero-downtime support (accepts current or valid grace-period keys).
   */
  public verifyCallback(providerId: string, payload: string, signature: string, versionHint?: number): boolean {
    const config = this.providerConfigs.get(providerId);
    if (!config) return false;

    if (!signature || typeof signature !== "string") {
      logger.warn(`[SignatureRotation] Missing callback signature for provider ${providerId}`);
      return false;
    }

    const now = new Date();
    // Candidates are either the hinted version or any ACTIVE/ROTATING key that hasn't expired
    const candidateKeys = config.keys.filter((k) => {
      if (versionHint && k.version !== versionHint) return false;
      return (k.status === "ACTIVE" || k.status === "ROTATING") && k.expiresAt > now;
    });

    const providedBuffer = Buffer.from(signature, "hex");

    for (const key of candidateKeys) {
      const hmac = crypto.createHmac("sha256", key.secret);
      hmac.update(payload);
      const expected = hmac.digest("hex");
      const expectedBuffer = Buffer.from(expected, "hex");

      if (providedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
        return true;
      }
    }

    logger.warn(`[SignatureRotation] Callback signature verification failed for provider ${providerId}`);
    return false;
  }

  /**
   * Verify a provider callback request against the active key version.
   * Returns true only when the signature is present and valid for the active key.
   */
  public verifyActiveCallback(providerId: string, payload: string, signature: string): boolean {
    const config = this.providerConfigs.get(providerId);
    if (!config) return false;

    if (!signature || typeof signature !== "string") {
      logger.warn(`[SignatureRotation] Missing callback signature for provider ${providerId}`);
      return false;
    }

    const activeKey = config.keys.find((k) => k.version === config.activeVersion);
    if (!activeKey || activeKey.status !== "ACTIVE" || activeKey.expiresAt <= new Date()) {
      logger.warn(`[SignatureRotation] No active signature key for provider ${providerId}`);
      return false;
    }

    const hmac = crypto.createHmac("sha256", activeKey.secret);
    hmac.update(payload);
    const expected = hmac.digest("hex");

    const providedBuffer = Buffer.from(signature, "hex");
    const expectedBuffer = Buffer.from(expected, "hex");

    if (providedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
      return true;
    }

    logger.warn(`[SignatureRotation] Callback signature verification failed for provider ${providerId}`);
    return false;
  }

  public getProviderKeys(providerId: string): SignatureKeyVersion[] {
    const config = this.providerConfigs.get(providerId);
    return config ? [...config.keys] : [];
  }
}

export const providerCallbackSignatureService = new ProviderCallbackSignatureService();
