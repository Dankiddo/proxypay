import { Request, Response, NextFunction } from "express";
import { z, ZodSchema } from "zod";
import { MAX_TRANSACTION_AMOUNT } from "../config/limits";

/**
 * Middleware to validate request body against a Zod schema
 */
export function validateRequest(schema: ZodSchema) {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      schema.parse(req.body);
      next();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          error: "Validation error",
          details: error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        });
      }
      next(error);
    }
  };
}

/**
 * Middleware to validate query parameters against a Zod schema
 */
export function validateQuery(schema: ZodSchema) {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      schema.parse(req.query);
      next();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          error: "Validation error",
          details: error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        });
      }
      next(error);
    }
  };
}

/**
 * Middleware to validate route parameters against a Zod schema
 */
export function validateParams(schema: ZodSchema) {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      schema.parse(req.params);
      next();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          error: "Validation error",
          details: error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        });
      }
      next(error);
    }
  };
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
