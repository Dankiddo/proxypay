/**
 * Environment helpers (#1079): resolve the active environment and
 * expose environment-aware configuration accessors.
 */

export type Environment = "development" | "staging" | "production";

export interface EnvironmentConfig {
  environment: Environment;
  nodeEnv: string;
  isProduction: boolean;
  isStaging: boolean;
  isDevelopment: boolean;
}

export function getEnvironment(
  nodeEnv: string | undefined = process.env.NODE_ENV,
): Environment {
  const env = (nodeEnv || "development").toLowerCase();
  if (env === "production" || env === "prod") return "production";
  if (env === "staging" || env === "stage") return "staging";
  return "development";
}

export function isProduction(): boolean {
  return getEnvironment() === "production";
}

export function isStaging(): boolean {
  return getEnvironment() === "staging";
}

export function isDevelopment(): boolean {
  return getEnvironment() === "development";
}

export function getEnvironmentConfig(): EnvironmentConfig {
  const environment = getEnvironment();
  return {
    environment,
    nodeEnv: process.env.NODE_ENV || "development",
    isProduction: environment === "production",
    isStaging: environment === "staging",
    isDevelopment: environment === "development",
  };
}
