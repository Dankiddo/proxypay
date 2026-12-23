export interface AppConfig {
  env: string;

  database: {
    url: string;
    ssl?: boolean;
    poolSize?: number;
    username?: string;
    password?: string;
    iamAuth?: boolean;
    [key: string]: unknown;
  };

  stellar: {
    network: "testnet" | "mainnet";
    horizonUrl: string;
    [key: string]: unknown;
  };

  providers: {
    airtel: {
      baseUrl: string;
      apiKey: string;
      apiSecret: string;
      timeoutMs?: number;
      maxRetries?: number;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };

  redis: {
    url: string;
    tls?: boolean;
    [key: string]: unknown;
  };

  transaction: {
    timeoutMinutes: number;
    maxAmount?: number;
    requireConfirmation?: boolean;
    [key: string]: unknown;
  };

  security?: {
    jwtSecret?: string;
    [key: string]: unknown;
  };

  rateLimit?: {
    max: number;
    windowMs?: number;
    [key: string]: unknown;
  };

  rateLimits?: {
    global?: { max: number; windowMs?: number };
    [key: string]: unknown;
  };

  [key: string]: unknown;
}
