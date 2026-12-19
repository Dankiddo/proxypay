import { Request, Response, NextFunction } from "express";
import { UAParser } from "ua-parser-js";
import logger, { childLogger } from "../utils/logger";
import { maskPIIDeep } from "../utils/masking";

/**
 * Request pathname without query string (avoids logging ?api_key=…, ?token=…, etc.).
 */
function loggedPath(req: Request): string {
  const raw = req.originalUrl ?? req.url ?? "/";
  const q = raw.indexOf("?");
  return (q >= 0 ? raw.slice(0, q) : raw) || "/";
}

/**
 * Parsed User-Agent fields extracted for analytics.
 * Raw UA string is retained for debugging but does not identify individuals on its own.
 */
interface ParsedUserAgent {
  raw: string | undefined;
  browser: string | undefined;
  os: string | undefined;
  device: "mobile" | "tablet" | "desktop" | "unknown";
}

/**
 * Parses the User-Agent header into structured browser/device fields.
 * Returns undefined values gracefully when the header is absent.
 */
function parseUserAgent(uaString: string | undefined): ParsedUserAgent {
  if (!uaString) {
    return {
      raw: undefined,
      browser: undefined,
      os: undefined,
      device: "unknown",
    };
  }

  const result = new UAParser(uaString).getResult();

  const device: ParsedUserAgent["device"] =
    result.device.type === "mobile"
      ? "mobile"
      : result.device.type === "tablet"
        ? "tablet"
        : result.browser.name
          ? "desktop"
          : "unknown";

  return {
    raw: uaString,
    browser: result.browser.name,
    os: result.os.name,
    device,
  };
}

/**
 * Returns true when the path belongs to a payment or transaction route.
 * Used to gate compliance-level body logging.
 */
function isPaymentRoute(path: string): boolean {
  return (
    path.includes("/transactions") ||
    path.includes("/deposit") ||
    path.includes("/withdraw") ||
    path.includes("/payment")
  );
}

/**
 * Logs each completed HTTP request. Uses pathname only (no query string),
 * and does not log headers or body, so API keys, tokens, and secrets in
 * URLs or payloads are not written to logs.
 *
 * User-Agent is parsed for analytics (browser/device) but no IP addresses,
 * cookies, or auth tokens are captured.
 *
 * For payment/transaction routes, the request body is logged with PII masked
 * to satisfy compliance auditing requirements.
 */
export function requestLogger(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const start = process.hrtime.bigint();
  let logged = false;

  const writeLog = (): void => {
    if (logged) return;
    logged = true;

    const durationNs = process.hrtime.bigint() - start;
    const responseTimeMs = Number(durationNs) / 1e6;

    // Propagate trace_id from the incoming request header when available so
    // all log lines for a single request share the same distributed trace id.
    const traceId =
      (req.headers["x-trace-id"] as string | undefined) ??
      (req.headers["x-request-id"] as string | undefined);

    const reqLogger = traceId ? childLogger(traceId) : logger;

    const path = loggedPath(req);

    const logEntry: Record<string, unknown> = {
      event: { dataset: "http.request" },
      method: req.method,
      path,
      statusCode: res.statusCode,
      responseTimeMs: Math.round(responseTimeMs * 1000) / 1000,
      http: {
        request: { method: req.method },
        response: { status_code: res.statusCode },
      },
      userAgent: parseUserAgent(req.headers["user-agent"]),
    };

    // For payment/transaction routes, log masked transaction fields for
    // compliance auditing. Only a safe subset of fields is captured.
    if (isPaymentRoute(path) && req.body) {
      const rawContext = {
        userId: req.body?.userId,
        amount: req.body?.amount,
        currency: req.body?.currency,
        provider: req.body?.provider,
        type: req.body?.type,
      };
      logEntry.transactionContext = maskPIIDeep(rawContext);
    }

    reqLogger.info(logEntry);
  };

  res.on("finish", writeLog);
  res.on("close", writeLog);

  next();
}

/**
 * Logs a structured compliance audit event for a financial transaction.
 * All fields are masked before writing so PII never appears in audit logs.
 *
 * @example
 * transactionAuditLogger({
 *   requestId: req.id,
 *   userId: payload.userId,
 *   amount: payload.amount,
 *   currency: payload.currency,
 *   status: 'completed',
 * });
 */
export function transactionAuditLogger(event: {
  requestId?: string;
  userId?: string;
  amount?: number;
  currency?: string;
  status?: string;
  path?: string;
  method?: string;
}): void {
  const masked = maskPIIDeep(event) as typeof event;

  logger.info({
    event: { dataset: "transaction.audit" },
    requestId: masked.requestId,
    userId: masked.userId,
    amount: masked.amount,
    currency: masked.currency,
    status: masked.status,
    path: masked.path,
    method: masked.method,
    timestamp: new Date().toISOString(),
  });
}
