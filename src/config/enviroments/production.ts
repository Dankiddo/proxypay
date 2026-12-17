import { AppConfig } from "./types";
import productionOverrides from "./production.json";
import { loadDatabaseCredentials } from "../credentials";

const databaseCredentials = loadDatabaseCredentials("production");

const config: AppConfig = {
  env: "production",

  database: {
    url: databaseCredentials.url,
    ssl: true,
    poolSize: Number(process.env.DB_POOL_SIZE || 10),
  },

  stellar: {
    network: "mainnet",
    horizonUrl: "https://horizon.stellar.org",
  },

  providers: {
    airtel: {
      baseUrl: process.env.AIRTEL_BASE_URL!,
      apiKey: process.env.AIRTEL_API_KEY!,
      apiSecret: process.env.AIRTEL_API_SECRET!,
      timeoutMs: Number(process.env.AIRTEL_TIMEOUT_MS || 10000),
      maxRetries: Number(process.env.AIRTEL_MAX_RETRIES || 2),
    },
  },

  redis: {
    url: process.env.REDIS_URL!,
  },

  transaction: {
    timeoutMinutes: Number(process.env.TRANSACTION_TIMEOUT_MINUTES || 30),
    maxAmount: Number(process.env.TRANSACTION_MAX_AMOUNT || 10000),
    requireConfirmation: true,
  },

  security: {
    ...productionOverrides.security,
  },

  rateLimits: {
    ...productionOverrides.rateLimits,
  },
};

export default config;