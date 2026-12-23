import { Request, Response, NextFunction } from "express";
import {
  WebhookRetryPolicyService,
  CreateRetryPolicyInput,
  UpdateRetryPolicyInput,
} from "../services/webhookRetryPolicyService";
import { ERROR_CODES } from "../constants/errorCodes";
import { createError } from "../middleware/errorHandler";
import logger from "../utils/logger";
import { WebhookCircuitBreakerRegistry } from "../services/webhookCircuitBreaker";
import { z } from "zod";
import { parseBody } from "../middleware/validation";

// Numeric fields accept numeric strings (previous behaviour used Number()),
// but NaN/Infinity and out-of-range values are rejected instead of persisted.
const retryPolicyFields = {
  maxAttempts: z.coerce.number().int().min(1).max(10).optional(),
  baseDelayMs: z.coerce.number().int().min(100).max(3_600_000).optional(),
  maxDelayMs: z.coerce.number().int().min(1000).max(86_400_000).optional(),
  jitterFactor: z.coerce.number().min(0).max(1).optional(),
  backoffMultiplier: z.coerce.number().min(1).max(10).optional(),
  retryableStatusCodes: z.array(z.coerce.number().int().min(100).max(599)).max(100).optional(),
};
const CreateRetryPolicyBodySchema = z.object({
  merchantId: z.string().trim().min(1).max(255),
  ...retryPolicyFields,
});
const UpdateRetryPolicyBodySchema = z.object({
  ...retryPolicyFields,
  // Strict boolean: Boolean("false") used to evaluate to true.
  isActive: z.boolean().optional(),
});
const ResetCircuitBreakerBodySchema = z.object({
  url: z.string().trim().min(1).max(2048),
});

const retryPolicyService = new WebhookRetryPolicyService();

interface AuthRequest extends Request {
  user?: {
    id: string;
    role: string;
    [key: string]: unknown;
  };
}

function requireAdminRole(req: Request): void {
  const user = (req as AuthRequest).user;
  if (!user || (user.role !== "admin" && user.role !== "super-admin")) {
    throw createError(ERROR_CODES.FORBIDDEN, "Admin access required", {
      message: "Admin access required",
    });
  }
}

export async function listRetryPolicies(req: Request, res: Response): Promise<void> {
  requireAdminRole(req);

  const limit = Math.min(parseInt(String(req.query.limit ?? "50"), 10) || 50, 200);
  const offset = parseInt(String(req.query.offset ?? "0"), 10) || 0;

  const { policies, total } = await retryPolicyService.list(limit, offset);
  res.json({ policies, total, limit, offset });
}

export async function getRetryPolicy(req: Request, res: Response): Promise<void> {
  requireAdminRole(req);

  const { id } = req.params;
  const policy = await retryPolicyService.getById(id);
  if (!policy) {
    throw createError(ERROR_CODES.NOT_FOUND, "Retry policy not found", {
      message: "Retry policy not found",
    });
  }
  res.json({ policy });
}

export async function createRetryPolicy(req: Request, res: Response): Promise<void> {
  requireAdminRole(req);

  const body = parseBody(CreateRetryPolicyBodySchema, req, res);
  if (!body) return;

  if (!body.merchantId) {
    throw createError(ERROR_CODES.INVALID_INPUT, "merchantId is required", {
      message: "merchantId must be a non-empty string",
    });
  }

  const input: CreateRetryPolicyInput = {
    merchantId: body.merchantId,
  };

  if (body.maxAttempts !== undefined) input.maxAttempts = body.maxAttempts;
  if (body.baseDelayMs !== undefined) input.baseDelayMs = body.baseDelayMs;
  if (body.maxDelayMs !== undefined) input.maxDelayMs = body.maxDelayMs;
  if (body.jitterFactor !== undefined) input.jitterFactor = body.jitterFactor;
  if (body.backoffMultiplier !== undefined) input.backoffMultiplier = body.backoffMultiplier;
  if (body.retryableStatusCodes !== undefined) {
    input.retryableStatusCodes = body.retryableStatusCodes;
  }

  const policy = await retryPolicyService.create(input);
  logger.info(
    { adminId: (req as AuthRequest).user?.id, merchantId: body.merchantId },
    "Retry policy created via admin",
  );

  res.status(201).json({ policy });
}

export async function updateRetryPolicy(req: Request, res: Response): Promise<void> {
  requireAdminRole(req);

  const { id } = req.params;
  const body = parseBody(UpdateRetryPolicyBodySchema, req, res);
  if (!body) return;

  const input: UpdateRetryPolicyInput = {};
  if (body.maxAttempts !== undefined) input.maxAttempts = body.maxAttempts;
  if (body.baseDelayMs !== undefined) input.baseDelayMs = body.baseDelayMs;
  if (body.maxDelayMs !== undefined) input.maxDelayMs = body.maxDelayMs;
  if (body.jitterFactor !== undefined) input.jitterFactor = body.jitterFactor;
  if (body.backoffMultiplier !== undefined) input.backoffMultiplier = body.backoffMultiplier;
  if (body.retryableStatusCodes !== undefined) {
    input.retryableStatusCodes = body.retryableStatusCodes;
  }
  if (body.isActive !== undefined) input.isActive = body.isActive;

  const policy = await retryPolicyService.update(id, input);
  if (!policy) {
    throw createError(ERROR_CODES.NOT_FOUND, "Retry policy not found", {
      message: "Retry policy not found",
    });
  }

  logger.info(
    { adminId: (req as AuthRequest).user?.id, policyId: id },
    "Retry policy updated via admin",
  );

  res.json({ policy });
}

export async function deleteRetryPolicy(req: Request, res: Response): Promise<void> {
  requireAdminRole(req);

  const { id } = req.params;
  const deleted = await retryPolicyService.delete(id);
  if (!deleted) {
    throw createError(ERROR_CODES.NOT_FOUND, "Retry policy not found", {
      message: "Retry policy not found",
    });
  }

  logger.info(
    { adminId: (req as AuthRequest).user?.id, policyId: id },
    "Retry policy deleted via admin",
  );

  res.json({ deleted: true });
}

export async function getMerchantRetryMetrics(req: Request, res: Response): Promise<void> {
  requireAdminRole(req);

  const { merchantId } = req.params;
  if (!merchantId) {
    throw createError(ERROR_CODES.INVALID_INPUT, "merchantId is required", {
      message: "merchantId is required",
    });
  }

  const metrics = await retryPolicyService.getRetryMetrics(merchantId);
  res.json(metrics);
}

export async function getOrCreateDefaultsForMerchant(req: Request, res: Response): Promise<void> {
  requireAdminRole(req);

  const { merchantId } = req.params;
  if (!merchantId) {
    throw createError(ERROR_CODES.INVALID_INPUT, "merchantId is required", {
      message: "merchantId is required",
    });
  }

  const policy = await retryPolicyService.getOrCreateDefaults(merchantId);
  res.json({ policy });
}

export async function getWebhookCircuitBreakerState(req: Request, res: Response): Promise<void> {
  requireAdminRole(req);

  const url = typeof req.query.url === "string" ? req.query.url : "";
  if (!url) {
    throw createError(ERROR_CODES.INVALID_INPUT, "url query parameter is required", {
      message: "url query parameter is required",
    });
  }

  const breaker = WebhookCircuitBreakerRegistry.get(url);
  res.json({ url, ...breaker.snapshot() });
}

export async function resetWebhookCircuitBreaker(req: Request, res: Response): Promise<void> {
  requireAdminRole(req);

  const body = parseBody(ResetCircuitBreakerBodySchema, req, res);
  if (!body) return;
  const url = body.url;
  if (!url) {
    throw createError(ERROR_CODES.INVALID_INPUT, "url is required", {
      message: "url must be a non-empty string",
    });
  }

  const breaker = WebhookCircuitBreakerRegistry.reset(url);
  if (!breaker) {
    throw createError(ERROR_CODES.NOT_FOUND, "Circuit breaker not found for this webhook URL", {
      message: "No circuit breaker registered for the given webhook URL",
    });
  }

  logger.info(
    { adminId: (req as AuthRequest).user?.id, webhookUrl: url },
    "Webhook circuit breaker manually reset via admin",
  );

  res.json({ reset: true, url, ...breaker.snapshot() });
}
