export const DEFAULT_TRANSACTION_SLA_MS = 60 * 60 * 1000;

function parseSlaMs(value: string | undefined): number | null {
  if (!value?.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * SLA window for a provider, e.g. MTN_TRANSACTION_SLA_MS, falling back to
 * TRANSACTION_SLA_MS and then one hour. A value of 0 disables the SLA.
 */
export function getTransactionSlaMs(provider: string): number {
  return (
    parseSlaMs(process.env[`${provider.toUpperCase()}_TRANSACTION_SLA_MS`]) ??
    parseSlaMs(process.env.TRANSACTION_SLA_MS) ??
    DEFAULT_TRANSACTION_SLA_MS
  );
}

/** Deadline measured from transaction creation, or undefined if there is none. */
export function getSlaDeadline(
  createdAt: Date | string | null | undefined,
  provider: string,
): Date | undefined {
  const slaMs = getTransactionSlaMs(provider);
  if (!createdAt || slaMs === 0) return undefined;
  const createdMs = new Date(createdAt).getTime();
  return Number.isNaN(createdMs) ? undefined : new Date(createdMs + slaMs);
}
