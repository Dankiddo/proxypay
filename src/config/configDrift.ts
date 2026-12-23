/**
 * Config drift detection between environments (#1131).
 *
 * At startup the deployed config is compared against a reference config
 * (supplied via CONFIG_REFERENCE_JSON, e.g. the reviewed production
 * values). Numeric settings such as fees and rate limits may deviate by
 * an acceptable percentage threshold; anything beyond it — or a missing,
 * extra, or changed non-numeric value — is reported as drift and alerted.
 * Secret values are compared for presence only, never logged.
 */

export interface ConfigDriftEntry {
  path: string;
  kind: "missing" | "extra" | "changed" | "beyond_threshold";
  /** Redacted for secret-looking keys. */
  actual: unknown;
  expected: unknown;
  /** Percent deviation for numeric entries, when computable. */
  deviationPercent?: number;
}

export interface ConfigDriftReport {
  drifted: boolean;
  entries: ConfigDriftEntry[];
  checkedPaths: number;
}

export interface ConfigDriftOptions {
  /** Acceptable numeric deviation, percent. Default 0 (exact). */
  tolerancePercent?: number;
  /** Per-path tolerance overrides, percent, keyed by dotted path. */
  pathTolerances?: Record<string, number>;
  /** Dotted paths to skip entirely (e.g. environment name, URLs). */
  ignorePaths?: string[];
}

const SECRET_KEY_PATTERN =
  /(secret|password|passwd|credential|api[_-]?key|token|private[_-]?key)/i;

function flatten(
  value: unknown,
  prefix: string,
  out: Map<string, unknown>,
): void {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) out.set(prefix, value);
    for (const [k, v] of entries) {
      flatten(v, prefix ? `${prefix}.${k}` : k, out);
    }
    return;
  }
  out.set(prefix, value);
}

function display(path: string, value: unknown): unknown {
  const leaf = path.split(".").pop() ?? path;
  if (SECRET_KEY_PATTERN.test(leaf)) {
    return value === undefined || value === "" || value === null
      ? "[unset]"
      : "[set]";
  }
  return value;
}

export function detectConfigDrift(
  actual: Record<string, unknown>,
  reference: Record<string, unknown>,
  options: ConfigDriftOptions = {},
): ConfigDriftReport {
  const ignore = new Set(options.ignorePaths ?? []);
  const flatActual = new Map<string, unknown>();
  const flatReference = new Map<string, unknown>();
  flatten(actual, "", flatActual);
  flatten(reference, "", flatReference);

  const entries: ConfigDriftEntry[] = [];
  let checkedPaths = 0;

  for (const [path, expected] of flatReference) {
    if (ignore.has(path)) continue;
    checkedPaths += 1;
    if (!flatActual.has(path)) {
      entries.push({
        path, kind: "missing",
        actual: undefined, expected: display(path, expected),
      });
      continue;
    }
    const actualValue = flatActual.get(path);
    const leaf = path.split(".").pop() ?? path;
    if (SECRET_KEY_PATTERN.test(leaf)) {
      const actualSet = actualValue !== undefined && actualValue !== "" && actualValue !== null;
      const expectedSet = expected !== undefined && expected !== "" && expected !== null;
      if (actualSet !== expectedSet) {
        entries.push({
          path, kind: "changed",
          actual: display(path, actualValue), expected: display(path, expected),
        });
      }
      continue;
    }
    if (typeof actualValue === "number" && typeof expected === "number") {
      if (actualValue === expected) continue;
      const tolerance =
        options.pathTolerances?.[path] ?? options.tolerancePercent ?? 0;
      const deviationPercent =
        expected === 0
          ? Infinity
          : Math.abs(((actualValue - expected) / expected) * 100);
      if (deviationPercent > tolerance) {
        entries.push({
          path, kind: "beyond_threshold",
          actual: actualValue, expected, deviationPercent,
        });
      }
      continue;
    }
    if (JSON.stringify(actualValue) !== JSON.stringify(expected)) {
      entries.push({
        path, kind: "changed",
        actual: display(path, actualValue), expected: display(path, expected),
      });
    }
  }

  for (const [path, actualValue] of flatActual) {
    if (ignore.has(path) || flatReference.has(path)) continue;
    entries.push({
      path, kind: "extra",
      actual: display(path, actualValue), expected: undefined,
    });
  }

  return { drifted: entries.length > 0, entries, checkedPaths };
}

export interface StartupDriftDeps {
  env?: NodeJS.ProcessEnv;
  alert?: (message: string, report: ConfigDriftReport) => void;
}

/**
 * Startup check: no-op unless CONFIG_REFERENCE_JSON is set. Alerts (via
 * the injected alerter, default console.error) on drift, and throws only
 * when CONFIG_DRIFT_FAIL_ON_DRIFT=true so a known-bad deploy can be
 * stopped while the default remains alert-only.
 */
export function checkConfigDriftAtStartup(
  actual: Record<string, unknown>,
  deps: StartupDriftDeps = {},
): ConfigDriftReport | null {
  const env = deps.env ?? process.env;
  const rawReference = env.CONFIG_REFERENCE_JSON;
  if (!rawReference) return null;

  let reference: Record<string, unknown>;
  try {
    reference = JSON.parse(rawReference);
  } catch {
    throw new Error("CONFIG_REFERENCE_JSON is not valid JSON");
  }
  const tolerance = Number(env.CONFIG_DRIFT_TOLERANCE_PERCENT ?? "0");
  const report = detectConfigDrift(actual, reference, {
    tolerancePercent: Number.isFinite(tolerance) ? tolerance : 0,
    ignorePaths: (env.CONFIG_DRIFT_IGNORE_PATHS ?? "")
      .split(",").map((p) => p.trim()).filter(Boolean),
  });
  if (report.drifted) {
    const summary = report.entries
      .map((e) => `${e.path} (${e.kind}: actual=${JSON.stringify(e.actual)} expected=${JSON.stringify(e.expected)})`)
      .join("; ");
    const message = `[ConfigDrift] Deployed config drifts from reference: ${summary}`;
    if (deps.alert) deps.alert(message, report);
    else console.error(message);
    if (env.CONFIG_DRIFT_FAIL_ON_DRIFT === "true") {
      throw new Error(message);
    }
  }
  return report;
}
