import {
  getMissingProviderConfig,
  validateProviderConfiguration,
} from "../../../src/services/mobilemoney/providers/configValidation";
import { MobileMoneyService } from "../../../src/services/mobilemoney/mobileMoneyService";
import logger from "../../../src/utils/logger";

const mtn = { MTN_API_KEY: "k", MTN_API_SECRET: "s", MTN_SUBSCRIPTION_KEY: "sub" };
const complete = {
  ...mtn,
  AIRTEL_API_KEY: "k",
  AIRTEL_API_SECRET: "s",
  ORANGE_API_KEY: "k",
  ORANGE_API_SECRET: "s",
};

describe("getMissingProviderConfig", () => {
  it("treats unset, empty and blank values as missing", () => {
    expect(getMissingProviderConfig("MTN", { MTN_API_KEY: "", MTN_API_SECRET: "  " })).toEqual([
      "MTN_API_KEY",
      "MTN_API_SECRET",
      "MTN_SUBSCRIPTION_KEY",
    ]);
    expect(getMissingProviderConfig("mtn", mtn)).toEqual([]);
  });

  it.each(["AIRTEL", "ORANGE"])("follows the %s integration mode", (prefix) => {
    const check = (env: Record<string, string>) =>
      getMissingProviderConfig(
        prefix,
        Object.fromEntries(Object.entries(env).map(([k, v]) => [`${prefix}_${k}`, v])),
      );

    expect(check({})).toEqual([`${prefix}_API_KEY`, `${prefix}_API_SECRET`]);
    expect(check({ PROXY_URL: "https://proxy" })).toEqual([]);
    expect(check({ MODE: "web" })).toEqual([
      `${prefix}_WEB_BASE_URL`,
      `${prefix}_USERNAME`,
      `${prefix}_PASSWORD`,
    ]);
    expect(check({ WEB_BASE_URL: "https://web", SESSION_STORE_PATH: "s.json" })).toEqual([]);
  });
});

describe("validateProviderConfiguration", () => {
  it("accepts a complete configuration", () => {
    expect(() => validateProviderConfiguration({ ...complete, NODE_ENV: "production" })).not.toThrow();
  });

  it.each(["production", "staging"])("throws in %s without exposing values", (NODE_ENV) => {
    const env = { ...complete, NODE_ENV, MTN_API_KEY: "", MTN_API_SECRET: "top-secret", ORANGE_API_SECRET: "" };
    let message = "";
    try {
      validateProviderConfiguration(env);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("mtn: missing MTN_API_KEY");
    expect(message).toContain("orange: missing ORANGE_API_SECRET");
    expect(message).not.toContain("top-secret");
  });

  it("only checks the listed providers and rejects unknown names", () => {
    const env = { ...mtn, NODE_ENV: "production" };
    expect(() => validateProviderConfiguration({ ...env, MOBILE_MONEY_PROVIDERS: " MTN " })).not.toThrow();
    expect(() => validateProviderConfiguration({ ...env, MOBILE_MONEY_PROVIDERS: "mtn,mtm" })).toThrow(
      "mtm: unknown provider",
    );
  });

  it("warns in development and skips sandbox mode", () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    validateProviderConfiguration({ NODE_ENV: "production", IS_SANDBOX: "true" });
    expect(warn).not.toHaveBeenCalled();
    validateProviderConfiguration({ NODE_ENV: "development" });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("MobileMoneyService routing", () => {
  const originalEnv = process.env;
  afterEach(() => {
    process.env = originalEnv;
  });

  it("rejects an unconfigured provider with a clear error", async () => {
    process.env = { ...originalEnv, ORANGE_API_KEY: "", ORANGE_API_SECRET: "" };
    delete process.env.ORANGE_PROXY_URL;
    delete process.env.ORANGE_MODE;

    await expect(
      new MobileMoneyService().sendPayout("orange", "+237690000000", "500"),
    ).rejects.toThrow("'orange' is not configured. Missing: ORANGE_API_KEY, ORANGE_API_SECRET");
  });
});
