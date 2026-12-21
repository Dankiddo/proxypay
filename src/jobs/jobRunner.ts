import type { PagerDutyService } from "../services/pagerDutyService";
import logger from "../utils/logger";
import { jobFailuresTotal, workerStartFailuresTotal } from "../utils/metrics";

export interface JobConfig {
  name: string;
  schedule: string;
  /**
   * Job body. Receives an AbortSignal that fires when the job exceeds its
   * timeout, so cooperative jobs can stop their own work; the scheduler
   * stops waiting either way (a hung job can no longer block its slot).
   */
  handler: (signal: AbortSignal) => Promise<void>;
  /** Page on-call via PagerDuty when this job fails. */
  critical?: boolean;
  /** Kill/wait limit for this run. Defaults to 5 minutes (1 hour if heavy). */
  timeoutMs?: number;
  /** Heavy jobs (reconciliation, backups, reports) get a 1-hour limit. */
  heavy?: boolean;
}

export const DEFAULT_JOB_TIMEOUT_MS = 5 * 60 * 1000;
export const HEAVY_JOB_TIMEOUT_MS = 60 * 60 * 1000;

export class JobTimeoutError extends Error {
  constructor(jobName: string, timeoutMs: number) {
    super(`Job "${jobName}" exceeded its timeout of ${timeoutMs}ms and was killed`);
    this.name = "JobTimeoutError";
  }
}

export function resolveJobTimeoutMs(job: JobConfig): number {
  if (job.timeoutMs !== undefined) {
    if (!Number.isFinite(job.timeoutMs) || job.timeoutMs <= 0) {
      throw new Error(`Job "${job.name}" has an invalid timeoutMs: ${job.timeoutMs}`);
    }
    return job.timeoutMs;
  }
  return job.heavy ? HEAVY_JOB_TIMEOUT_MS : DEFAULT_JOB_TIMEOUT_MS;
}

/** Run a handler under a timeout; rejects with JobTimeoutError on expiry. */
export async function runWithTimeout(
  job: JobConfig,
): Promise<void> {
  const timeoutMs = resolveJobTimeoutMs(job);
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new JobTimeoutError(job.name, timeoutMs));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([
      Promise.resolve().then(() => job.handler(controller.signal)),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let failureAlerting: PagerDutyService | null = null;

/** Register the PagerDuty service used to page on critical job failures. */
export function setJobFailureAlerting(service: PagerDutyService | null): void {
  failureAlerting = service;
}

/**
 * Run a scheduled job. Failures are never re-thrown (so one broken job can't
 * take down the scheduler) but are made visible: a job_failures_total metric
 * is incremented, the error is logged via the structured logger, and
 * critical jobs page on-call through PagerDuty.
 */
export async function runJob(
  job: JobConfig,
  alerting: PagerDutyService | null = failureAlerting,
): Promise<void> {
  console.log(`[${job.name}] Starting job`);
  try {
    await runWithTimeout(job);
    console.log(`[${job.name}] Completed`);
  } catch (err) {
    jobFailuresTotal.inc({ job_name: job.name });
    logger.error(
      { err, job_name: job.name, critical: !!job.critical },
      `[${job.name}] Scheduled job failed`,
    );

    if (job.critical && alerting) {
      await alerting
        .triggerAlert({
          summary: `[CRITICAL] Scheduled job "${job.name}" failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
          dedupKey: `job-failure-${job.name}`,
          source: "proxypay-scheduler",
          details: { job_name: job.name, schedule: job.schedule },
        })
        .catch((alertErr) =>
          logger.error(
            { err: alertErr, job_name: job.name },
            "Failed to send PagerDuty alert for job failure",
          ),
        );
    }
  }
}

/**
 * Handle a background worker that failed to start. The app keeps running,
 * so make the degraded state visible: increment
 * worker_start_failures_total{worker_name}, log at error level, and page
 * on-call via PagerDuty.
 */
export async function handleWorkerStartFailure(
  workerName: string,
  err: unknown,
  alerting: PagerDutyService | null = failureAlerting,
): Promise<void> {
  workerStartFailuresTotal.inc({ worker_name: workerName });
  logger.error(
    { err, worker_name: workerName },
    `[scheduler] ${workerName} failed to start`,
  );

  if (!alerting) return;
  await alerting
    .triggerAlert({
      summary: `[CRITICAL] ${workerName} failed to start: ${
        err instanceof Error ? err.message : String(err)
      }`,
      dedupKey: `worker-start-failure-${workerName}`,
      source: "proxypay-scheduler",
      details: { worker_name: workerName },
    })
    .catch((alertErr) =>
      logger.error(
        { err: alertErr, worker_name: workerName },
        "Failed to send PagerDuty alert for worker start failure",
      ),
    );
}
