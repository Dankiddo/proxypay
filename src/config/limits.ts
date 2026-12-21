import { getConfigValue } from './appConfig';

export enum KYCLevel {
  Unverified = 'unverified',
  Basic = 'basic',
  Full = 'full'
}

export interface LimitConfig {
  [KYCLevel.Unverified]: number;
  [KYCLevel.Basic]: number;
  [KYCLevel.Full]: number;
}

export type EnvironmentName = 'development' | 'staging' | 'production';

/**
 * Resolve the current environment from NODE_ENV, defaulting to production
 * so that an unset environment never yields overly permissive limits.
 */
export function resolveEnvironment(): EnvironmentName {
  const env = (process.env.NODE_ENV || 'production').toLowerCase();
  if (env === 'development' || env === 'dev' || env === 'test') {
    return 'development';
  }
  if (env === 'staging' || env === 'stage') {
    return 'staging';
  }
  return 'production';
}

/**
 * Environment-specific transaction limits by KYC level.
 * Production limits are intentionally stricter than development/staging.
 */
const ENVIRONMENT_TRANSACTION_LIMITS: Record<EnvironmentName, LimitConfig> = {
  development: {
    [KYCLevel.Unverified]: 10000,
    [KYCLevel.Basic]: 100000,
    [KYCLevel.Full]: 1000000,
  },
  staging: {
    [KYCLevel.Unverified]: 5000,
    [KYCLevel.Basic]: 50000,
    [KYCLevel.Full]: 500000,
  },
  production: {
    [KYCLevel.Unverified]: 1000,
    [KYCLevel.Basic]: 10000,
    [KYCLevel.Full]: 100000,
  },
};

/**
 * Environment-specific per-transaction amount limits.
 * Production limits are intentionally stricter than development/staging.
 */
const ENVIRONMENT_AMOUNT_LIMITS: Record<EnvironmentName, { min: number; max: number }> = {
  development: { min: 1, max: 1000000 },
  staging: { min: 1, max: 500000 },
  production: { min: 1, max: 100000 },
};

/**
 * Get transaction limits by KYC level from centralized configuration,
 * falling back to environment-specific defaults when not explicitly configured.
 */
export function getTransactionLimitsConfig(env: EnvironmentName = resolveEnvironment()): LimitConfig {
  const limits = getConfigValue('transactionLimits');
  const defaults = ENVIRONMENT_TRANSACTION_LIMITS[env];
  return {
    [KYCLevel.Unverified]: limits?.unverified ?? defaults[KYCLevel.Unverified],
    [KYCLevel.Basic]: limits?.basic ?? defaults[KYCLevel.Basic],
    [KYCLevel.Full]: limits?.full ?? defaults[KYCLevel.Full],
  };
}

export const CURRENT_ENVIRONMENT: EnvironmentName = resolveEnvironment();
export const TRANSACTION_LIMITS: LimitConfig = (() => {
  const configured = getTransactionLimitsConfig(CURRENT_ENVIRONMENT);
  if (CURRENT_ENVIRONMENT !== 'production') return configured;
  const caps = ENVIRONMENT_TRANSACTION_LIMITS.production;
  return {
    [KYCLevel.Unverified]: Math.min(configured[KYCLevel.Unverified], caps[KYCLevel.Unverified]),
    [KYCLevel.Basic]: Math.min(configured[KYCLevel.Basic], caps[KYCLevel.Basic]),
    [KYCLevel.Full]: Math.min(configured[KYCLevel.Full], caps[KYCLevel.Full]),
  };
})();

// Default upper bound for a single transaction (10,000,000 in smallest currency unit)
export const DEFAULT_MAX_TRANSACTION_AMOUNT = 10_000_000;

// Per-transaction amount limits from config, falling back to environment-specific defaults
const amountDefaults = ENVIRONMENT_AMOUNT_LIMITS[CURRENT_ENVIRONMENT];
export const MIN_TRANSACTION_AMOUNT = getConfigValue('transactions.minAmount') ?? amountDefaults.min;
export const MAX_TRANSACTION_AMOUNT = Math.min(
  getConfigValue('transactions.maxAmount') ?? amountDefaults.max,
  CURRENT_ENVIRONMENT === 'production'
    ? ENVIRONMENT_AMOUNT_LIMITS.production.max
    : Number.POSITIVE_INFINITY,
);

// Validation on module load
function validateLimits(limits: LimitConfig): void {
  const values = Object.values(limits);
  if (values.some(v => v <= 0 || !isFinite(v))) {
    throw new Error('All transaction limits must be positive finite numbers');
  }
  if (limits[KYCLevel.Basic] < limits[KYCLevel.Unverified]) {
    throw new Error('Basic KYC limit must be >= Unverified limit');
  }
  if (limits[KYCLevel.Full] < limits[KYCLevel.Basic]) {
    throw new Error('Full KYC limit must be >= Basic limit');
  }
}

function validateAmountLimits(): void {
  if (MIN_TRANSACTION_AMOUNT <= 0 || !isFinite(MIN_TRANSACTION_AMOUNT)) {
    throw new Error('MIN_TRANSACTION_AMOUNT must be a positive finite number');
  }
  if (MAX_TRANSACTION_AMOUNT <= 0 || !isFinite(MAX_TRANSACTION_AMOUNT)) {
    throw new Error('MAX_TRANSACTION_AMOUNT must be a positive finite number');
  }
  if (MIN_TRANSACTION_AMOUNT > MAX_TRANSACTION_AMOUNT) {
    throw new Error('MIN_TRANSACTION_AMOUNT must be <= MAX_TRANSACTION_AMOUNT');
  }
}

validateLimits(TRANSACTION_LIMITS);
validateAmountLimits();
