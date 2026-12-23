const loggerErrorMock = jest.fn();
jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: { error: (...a: unknown[]) => loggerErrorMock(...a), warn: jest.fn(), info: jest.fn() },
}));
jest.mock("../../src/utils/metrics", () => ({
  jobFailuresTotal: { inc: jest.fn() },
  workerStartFailuresTotal: { inc: jest.fn() },
}));

import {
  DEFAULT_JOB_TIMEOUT_MS,
  HEAVY_JOB_TIMEOUT_MS,
  JobTimeoutError,
  resolveJobTimeoutMs,
  runJob,
  runWithTimeout,
} from "../../src/jobs/jobRunner";

describe("job timeouts (#1132)", () => {
  beforeEach(() => jest.spyOn(console, "log").mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it("defaults to 5 minutes, 1 hour for heavy jobs, explicit wins", () => {
    const base = { name: "j", schedule: "* * * * *", handler: async () => {} };
    expect(resolveJobTimeoutMs(base)).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(resolveJobTimeoutMs({ ...base, heavy: true })).toBe(HEAVY_JOB_TIMEOUT_MS);
    expect(resolveJobTimeoutMs({ ...base, heavy: true, timeoutMs: 1000 })).toBe(1000);
    expect(() => resolveJobTimeoutMs({ ...base, timeoutMs: 0 })).toThrow(/invalid timeoutMs/);
  });

  it("kills a hung job and aborts its signal", async () => {
    let aborted = false;
    const job = {
      name: "hung", schedule: "* * * * *", timeoutMs: 20,
      handler: (signal: AbortSignal) => new Promise<void>(() => {
        signal.addEventListener("abort", () => { aborted = true; });
      }),
    };
    await expect(runWithTimeout(job)).rejects.toBeInstanceOf(JobTimeoutError);
    expect(aborted).toBe(true);
  });

  it("runJob records a timeout as a failure instead of hanging", async () => {
    const job = {
      name: "hung", schedule: "* * * * *", timeoutMs: 20,
      handler: () => new Promise<void>(() => {}),
    };
    await expect(runJob(job, null)).resolves.toBeUndefined();
    expect(loggerErrorMock).toHaveBeenCalled();
  });

  it("a job finishing in time is unaffected", async () => {
    const job = {
      name: "ok", schedule: "* * * * *", timeoutMs: 1000,
      handler: jest.fn().mockResolvedValue(undefined),
    };
    await expect(runWithTimeout(job)).resolves.toBeUndefined();
    expect(job.handler).toHaveBeenCalledWith(expect.any(AbortSignal));
  });
});
