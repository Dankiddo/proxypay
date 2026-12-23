import {
  checkConfigDriftAtStartup,
  detectConfigDrift,
} from "../../src/config/configDrift";

describe("config drift detection (#1131)", () => {
  it("reports no drift for identical config", () => {
    const report = detectConfigDrift(
      { fees: { percent: 1.5 }, limits: { daily: 1000 } },
      { fees: { percent: 1.5 }, limits: { daily: 1000 } },
    );
    expect(report.drifted).toBe(false);
    expect(report.checkedPaths).toBe(2);
  });

  it("allows numeric deviation within the threshold, flags beyond it", () => {
    const within = detectConfigDrift({ rateLimit: 105 }, { rateLimit: 100 },
      { tolerancePercent: 10 });
    expect(within.drifted).toBe(false);
    const beyond = detectConfigDrift({ rateLimit: 200 }, { rateLimit: 100 },
      { tolerancePercent: 10 });
    expect(beyond.entries).toEqual([expect.objectContaining({
      path: "rateLimit", kind: "beyond_threshold", deviationPercent: 100,
    })]);
  });

  it("flags missing, extra and changed values without leaking secrets", () => {
    const report = detectConfigDrift(
      { extra: 1, callbackSecret: "", env: "production" },
      { fees: 1, callbackSecret: "reference-secret", env: "staging" },
    );
    const kinds = Object.fromEntries(report.entries.map((e) => [e.path, e.kind]));
    expect(kinds).toEqual({ fees: "missing", callbackSecret: "changed", env: "changed", extra: "extra" });
    expect(JSON.stringify(report)).not.toContain("reference-secret");
  });

  it("startup check is a no-op without a reference and alerts on drift", () => {
    expect(checkConfigDriftAtStartup({ a: 1 }, { env: {} as any })).toBeNull();
    const alert = jest.fn();
    const report = checkConfigDriftAtStartup({ a: 2 }, {
      env: { CONFIG_REFERENCE_JSON: JSON.stringify({ a: 1 }) } as any, alert,
    });
    expect(report?.drifted).toBe(true);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("a (beyond_threshold"), report);
  });
});
