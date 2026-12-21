import { AppConfig } from "./types";
import { loadDatabaseCredentials } from "../credentials";
import stagingOverrides from "./staging.json";

const overrides = stagingOverrides as Partial<AppConfig>;

const databaseCredentials = loadDatabaseCredentials("staging");

const config: AppConfig = {
  env: "staging",

  database: {
    url: process.env.DB_URL || databaseCredentials.url,
    ...(databaseCredentials.username
      ? { username: databaseCredentials.username }
      : {}),
    ...(databaseCredentials.password
      ? { password: databaseCredentials.password }
      : {}),
    ...(databaseCredentials.iamAuth ? { iamAuth: databaseCredentials.iamAuth } : {}),
    ...(overrides.database || {}),
  },

  stellar: {
    network: "testnet",
    horizonUrl: "https://horizon-testnet.stellar.org",
    ...(overrides.stellar || {}),
  },

  providers: {
    airtel: {
      baseUrl: process.env.AIRTEL_BASE_URL!,
      apiKey: process.env.AIRTEL_API_KEY!,
      apiSecret: process.env.AIRTEL_API_SECRET!,
      ...(overrides.providers?.airtel || {}),
    },
    ...(overrides.providers || {}),
  },

  redis: {
    url: process.env.REDIS_URL!,
    ...(overrides.redis || {}),
  },

  transaction: {
    timeoutMinutes: Number(process.env.TRANSACTION_TIMEOUT_MINUTES || 30),
    ...(overrides.transaction || {}),
  },

  ...overrides,
};

export default config;