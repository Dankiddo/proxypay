import { Request, Response, NextFunction } from "express";
import { z, ZodType } from "zod";
import { MAX_TRANSACTION_AMOUNT } from "../config/limits";

type RequestPart = "body" | "query" | "params";

function formatIssues(error: z.ZodError) {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}

/**
 * Build a middleware that validates one part of the request against a Zod
 * schema and REPLACES it with the parsed output.
 *
 * Replacing (rather than only checking) matters: Zod strips unknown keys and
 * applies coercions/transforms/defaults, so handlers only ever see the shape
 * the schema describes. Unexpected nesting or extra fields never reach
 * business logic.
 */
function validatePart(part: RequestPart, schema: ZodType) {
  return (req: Request, res: Response, next: NextFunction) => {
    // A request with no body (e.g. no Content-Type) is treated as an empty
    // object so schemas with only optional fields still pass.
    const input = part === "body" ? (req.body ?? {}) : req[part];
    const result = schema.safeParse(input);
    if (!result.success) {
      return res.status(400).json({
        error: "Validation error",
        details: formatIssues(result.error),
      });
    }
    if (part === "query") {
      // req.query may be a getter in some Express versions; define it explicitly.
      Object.defineProperty(req, "query", {
        value: result.data,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    } else {
      (req as unknown as Record<RequestPart, unknown>)[part] = result.data;
    }
    next();
  };
}

/**
 * Inline variant for controllers: parse req.body and return the typed data,
 * or send the standard 400 response and return undefined.
 *
 *   const body = parseBody(MySchema, req, res);
 *   if (!body) return;
 */
export function parseBody<T extends ZodType>(
  schema: T,
  req: Request,
  res: Response,
): z.infer<T> | undefined {
  const result = schema.safeParse(req.body ?? {});
  if (!result.success) {
    res.status(400).json({
      error: "Validation error",
      details: formatIssues(result.error),
    });
    return undefined;
  }
  return result.data;
}

/** Validate (and replace) req.body against a Zod schema. */
export function validateRequest(schema: ZodType) {
  return validatePart("body", schema);
}

/** Alias of validateRequest for readability at call sites. */
export const validateBody = validateRequest;

/** Validate (and replace) req.query against a Zod schema. */
export function validateQuery(schema: ZodType) {
  return validatePart("query", schema);
}

/** Validate (and replace) req.params against a Zod schema. */
export function validateParams(schema: ZodType) {
  return validatePart("params", schema);
}

/**
 * Validate a transaction amount against shared bounds.
 * Ensures the amount is a positive finite number and does not exceed
 * MAX_TRANSACTION_AMOUNT. Throws an Error when violated.
 */
export function assertValidTransactionAmount(
  amount: unknown,
  maxAmount: number = MAX_TRANSACTION_AMOUNT
): number {
  if (typeof amount !== "number" || !Number.isFinite(amount)) {
    throw new Error("Transaction amount must be a finite number");
  }
  if (amount <= 0) {
    throw new Error("Transaction amount must be positive");
  }
  if (amount > maxAmount) {
    throw new Error(
      `Transaction amount exceeds maximum allowed of ${maxAmount}`
    );
  }
  return amount;
}

/**
 * Middleware to validate the transaction amount in the request body.
 * Returns a 400 validation error with details when violated.
 */
export function validateTransactionAmount(
  maxAmount: number = MAX_TRANSACTION_AMOUNT
) {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      assertValidTransactionAmount(req.body?.amount, maxAmount);
      next();
    } catch (error) {
      return res.status(400).json({
        error: "Validation error",
        details: [
          {
            path: "amount",
            message: error instanceof Error ? error.message : "Invalid amount",
          },
        ],
      });
    }
  };
}

/**
 * Zod schema for a bounded transaction amount, usable in route schemas.
 */
export function transactionAmountSchema(
  maxAmount: number = MAX_TRANSACTION_AMOUNT
) {
  return z
    .number()
    .finite()
    .positive()
    .max(maxAmount, `Transaction amount exceeds maximum allowed of ${maxAmount}`);
}
