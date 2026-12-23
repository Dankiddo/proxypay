import { pool } from "../config/database";
import logger from "../utils/logger";

/**
 * Backup of critical configuration changes (#1130).
 *
 * Every change to fee config, provider settings or rate limits is copied
 * into critical_config_backups (separate from the live config tables) with
 * a 90-day retention window, so a corrupted config can be recovered from
 * the previous value. Secret-looking fields are redacted before storage:
 * the backup proves what changed without becoming a second copy of the
 * credentials themselves.
 */

export const CONFIG_BACKUP_RETENTION_DAYS = 90;

const SECRET_KEY_PATTERN =
  /(secret|password|passwd|credential|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key)/i;

export function redactConfigSecrets<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => redactConfigSecrets(item)) as T;
  }
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY_PATTERN.test(key)
        ? "[REDACTED]"
        : redactConfigSecrets(v);
    }
    return out as T;
  }
  return value;
}

export interface CriticalConfigChange {
  /** e.g. "fee_configuration", "provider_configuration", "rate_limit". */
  configType: string;
  configId: string;
  action: "CREATE" | "UPDATE" | "DELETE" | "ACTIVATE" | "ROLLBACK";
  previousValue: unknown;
  newValue: unknown;
  changedBy?: string;
}

export interface ConfigBackupRow {
  id: string;
  config_type: string;
  config_id: string;
  action: string;
  previous_value: unknown;
  new_value: unknown;
  changed_by: string | null;
  created_at: Date;
  expires_at: Date;
}

type QueryFn = (
  text: string,
  params?: unknown[],
) => Promise<{ rows: any[]; rowCount: number | null }>;

export class CriticalConfigBackupService {
  constructor(private readonly query: QueryFn = (t, p) => pool.query(t, p as any)) {}

  async backupConfigChange(
    change: CriticalConfigChange,
    now: Date = new Date(),
  ): Promise<void> {
    const expiresAt = new Date(
      now.getTime() + CONFIG_BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );
    await this.query(
      `INSERT INTO critical_config_backups
         (config_type, config_id, action, previous_value, new_value,
          changed_by, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        change.configType,
        change.configId,
        change.action,
        change.previousValue == null
          ? null
          : JSON.stringify(redactConfigSecrets(change.previousValue)),
        change.newValue == null
          ? null
          : JSON.stringify(redactConfigSecrets(change.newValue)),
        change.changedBy ?? null,
        now,
        expiresAt,
      ],
    );
  }

  /**
   * Best-effort variant for in-memory config services whose change has
   * already been applied: a backup failure is logged loudly rather than
   * silently dropped, but does not roll back the live config.
   */
  async backupConfigChangeBestEffort(
    change: CriticalConfigChange,
  ): Promise<boolean> {
    try {
      await this.backupConfigChange(change);
      return true;
    } catch (err) {
      logger.error(
        { err, configType: change.configType, configId: change.configId },
        "Failed to back up critical config change",
      );
      return false;
    }
  }

  async listBackups(
    configType: string,
    configId: string,
    limit = 50,
  ): Promise<ConfigBackupRow[]> {
    const result = await this.query(
      `SELECT * FROM critical_config_backups
        WHERE config_type = $1 AND config_id = $2 AND expires_at > NOW()
        ORDER BY created_at DESC LIMIT $3`,
      [configType, configId, Math.min(Math.max(limit, 1), 500)],
    );
    return result.rows as ConfigBackupRow[];
  }

  /** Enforce the 90-day retention policy. Returns rows deleted. */
  async pruneExpiredBackups(now: Date = new Date()): Promise<number> {
    const result = await this.query(
      `DELETE FROM critical_config_backups WHERE expires_at <= $1`,
      [now],
    );
    return result.rowCount ?? 0;
  }
}

export const criticalConfigBackupService = new CriticalConfigBackupService();
