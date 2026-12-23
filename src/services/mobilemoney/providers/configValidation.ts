import logger from "../../../utils/logger";

type Env = Record<string, string | undefined>;

const DEFAULT_PROVIDERS = ["mtn", "airtel", "orange"];

const isSet = (value: string | undefined): boolean => Boolean(value?.trim());

const missing = (env: Env, names: string[]): string[] =>
  names.filter((name) => !isSet(env[name]));

/** Mirrors resolveMode()/buildConfig() in the Airtel and Orange providers. */
function missingForSessionProvider(
  env: Env,
  prefix: "AIRTEL" | "ORANGE",
  webBaseUrlNames: string[],
  usernameNames: string[],
  passwordNames: string[],
): string[] {
  const anySet = (names: string[]) => names.some((name) => isSet(env[name]));
  const hasSession = isSet(env[`${prefix}_SESSION_STORE_PATH`]);

  if (isSet(env[`${prefix}_PROXY_URL`])) return [];

  const mode = env[`${prefix}_MODE`];
  const usesWeb =
    mode === "web" ||
    (mode !== "direct" &&
      anySet(webBaseUrlNames) &&
      (anySet(usernameNames) || hasSession));

  if (!usesWeb) {
    return missing(env, [`${prefix}_API_KEY`, `${prefix}_API_SECRET`]);
  }

  const groups = hasSession
    ? [webBaseUrlNames]
    : [webBaseUrlNames, usernameNames, passwordNames];
  return groups.filter((names) => !anySet(names)).map((names) => names[0]);
}

const REQUIREMENTS: Record<string, (env: Env) => string[]> = {
  mtn: (env) =>
    missing(env, ["MTN_API_KEY", "MTN_API_SECRET", "MTN_SUBSCRIPTION_KEY"]),
  airtel: (env) =>
    missingForSessionProvider(
      env,
      "AIRTEL",
      ["AIRTEL_WEB_BASE_URL", "AIRTEL_BASE_URL"],
      ["AIRTEL_USERNAME"],
      ["AIRTEL_PASSWORD"],
    ),
  orange: (env) =>
    missingForSessionProvider(
      env,
      "ORANGE",
      ["ORANGE_WEB_BASE_URL"],
      ["ORANGE_USERNAME", "ORANGE_API_KEY"],
      ["ORANGE_PASSWORD", "ORANGE_API_SECRET"],
    ),
  vodacom: (env) => missing(env, ["VODACOM_API_KEY", "VODACOM_PUBLIC_KEY"]),
};

export class ProviderConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderConfigurationError";
  }
}

/** Names (never values) of the settings a provider still needs. */
export function getMissingProviderConfig(
  provider: string,
  env: Env = process.env,
): string[] {
  return REQUIREMENTS[provider.toLowerCase()]?.(env) ?? [];
}

/** Rejects routing to a provider whose credentials are not configured. */
export function assertProviderConfigured(
  provider: string,
  env: Env = process.env,
): void {
  const names = getMissingProviderConfig(provider, env);
  if (names.length > 0) {
    throw new ProviderConfigurationError(
      `Mobile money provider '${provider.toLowerCase()}' is not configured. Missing: ${names.join(", ")}`,
    );
  }
}

/**
 * Startup check. Covers the providers listed in MOBILE_MONEY_PROVIDERS (default
 * mtn, airtel, orange). Throws in production and staging; elsewhere it warns, so
 * local development does not need credentials for every provider.
 */
export function validateProviderConfiguration(env: Env = process.env): void {
  if (env.NODE_ENV === "test" || env.IS_SANDBOX === "true") return;

  const listed = (env.MOBILE_MONEY_PROVIDERS ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  const providers = listed.length > 0 ? listed : DEFAULT_PROVIDERS;

  const problems = providers.flatMap((provider) => {
    if (!(provider in REQUIREMENTS)) {
      return [
        `${provider}: unknown provider (supported: ${Object.keys(REQUIREMENTS).join(", ")})`,
      ];
    }
    const names = getMissingProviderConfig(provider, env);
    return names.length > 0 ? [`${provider}: missing ${names.join(", ")}`] : [];
  });
  if (problems.length === 0) return;

  const message =
    `Invalid mobile money provider configuration:\n  - ${problems.join("\n  - ")}\n` +
    "Set the missing variables, or list only the providers you use in MOBILE_MONEY_PROVIDERS.";

  if (env.NODE_ENV === "production" || env.NODE_ENV === "staging") {
    throw new ProviderConfigurationError(message);
  }
  logger.warn(message);
}
