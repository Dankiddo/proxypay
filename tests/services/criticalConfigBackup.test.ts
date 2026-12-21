jest.mock("../../src/config/database", () => ({ pool: { query: jest.fn() } }));
jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

import {
  CriticalConfigBackupService,
  CONFIG_BACKUP_RETENTION_DAYS,
  redactConfigSecrets,
} from "../../src/services/criticalConfigBackupService";

describe("critical config backups (#1130)", () => {
  it("stores previous and new values with a 90-day expiry", async () => {
    const query = jest.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    const service = new CriticalConfigBackupService(query as any);
    const now = new Date("2026-12-20T00:00:00Z");
    await service.backupConfigChange({
      configType: "fee_configuration", configId: "f1", action: "UPDATE",
      previousValue: { feePercentage: 1 }, newValue: { feePercentage: 2 },
      changedBy: "admin",
    }, now);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("critical_config_backups");
    expect(params[0]).toBe("fee_configuration");
    expect(JSON.parse(params[3])).toEqual({ feePercentage: 1 });
    const expires = params[7] as Date;
    expect((expires.getTime() - now.getTime()) / 86400000)
      .toBe(CONFIG_BACKUP_RETENTION_DAYS);
  });

  it("redacts credentials before backup", () => {
    expect(redactConfigSecrets({
      apiEndpoint: "https://x", apiKey: "shh",
      nested: { callbackSecret: "shh", rateLimit: 10 },
    })).toEqual({
      apiEndpoint: "https://x", apiKey: "[REDACTED]",
      nested: { callbackSecret: "[REDACTED]", rateLimit: 10 },
    });
  });

  it("prunes backups past retention", async () => {
    const query = jest.fn().mockResolvedValue({ rows: [], rowCount: 3 });
    const service = new CriticalConfigBackupService(query as any);
    await expect(service.pruneExpiredBackups()).resolves.toBe(3);
    expect(query.mock.calls[0][0]).toContain("DELETE FROM critical_config_backups");
  });
});
