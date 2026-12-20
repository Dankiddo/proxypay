import { Request, Response, NextFunction } from "express";
import { z, ZodType } from "zod";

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
