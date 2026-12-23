import { Router, Request, Response } from "express";
import crypto from "crypto";
import {
  addSyncJob,
  getSyncJobById,
  getSyncQueueStats,
} from "../queue/syncQueue";
import { authenticateToken } from "../middleware/auth";
import { requirePermission } from "../middleware/rbac";
import { TransactionModel } from "../models/transaction";
import {
  assertTransferAmountMatchesInvoice,
  declaredInvoiceTotal,
} from "../services/accounting/amountValidation";

const transactionModel = new TransactionModel();
import { z } from "zod";
import { validateRequest } from "../middleware/validation";

const AccountingSyncSchema = z.object({
  transactionId: z.string().min(1).max(255),
  platform: z.enum(["quickbooks", "xero"]),
  payload: z.record(z.string(), z.unknown()),
});

export const accountingRoutes = Router();

// Apply auth token validation middleware to all accounting routes
accountingRoutes.use(authenticateToken);

/**
 * POST /api/accounting/sync
 * Enqueues a QuickBooks or Xero sync job
 */
accountingRoutes.post("/sync", validateRequest(AccountingSyncSchema), async (req: Request, res: Response) => {
  const { transactionId, platform, payload } = req.body;

  if (!transactionId) {
    return res
      .status(400)
      .json({ error: "Missing required parameter: transactionId" });
  }

  if (!platform || (platform !== "quickbooks" && platform !== "xero")) {
    return res
      .status(400)
      .json({ error: "platform must be either 'quickbooks' or 'xero'" });
  }

  if (!payload || typeof payload !== "object") {
    return res
      .status(400)
      .json({ error: "Missing or invalid parameter: payload" });
  }

  if (
    payload.amount === undefined ||
    payload.amount === null ||
    payload.amount === ""
  ) {
    return res
      .status(400)
      .json({ error: "Missing required parameter: payload.amount" });
  }

  // The amount being posted must match the stored transaction (invoice)
  // total. Comparing only against a client-supplied total would let a
  // caller post any amount, so the authoritative total is loaded here
  // and a mismatch is rejected before the job is enqueued.
  let transaction;
  try {
    transaction = await transactionModel.findById(
      transactionId,
      req.jwtUser!.userId,
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({
      error: "Failed to validate transfer amount",
      message,
    });
  }
  if (!transaction) {
    return res.status(404).json({ error: "Transaction not found" });
  }

  try {
    assertTransferAmountMatchesInvoice(payload.amount, transaction.amount);
    const invoiceTotal = declaredInvoiceTotal(payload);
    if (invoiceTotal !== undefined) {
      assertTransferAmountMatchesInvoice(payload.amount, invoiceTotal);
    }
  } catch {
    return res
      .status(400)
      .json({ error: "Transfer amount doesn't match invoice" });
  }

  const syncId = crypto.randomUUID();

  try {
    const job = await addSyncJob({
      syncId,
      userId: req.jwtUser!.userId,
      transactionId,
      platform,
      payload,
    });

    return res.status(202).json({
      success: true,
      message: `${platform.toUpperCase()} sync enqueued successfully.`,
      syncId,
      jobId: job.id,
      statusUrl: `/api/accounting/sync/${job.id}`,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({
      error: "Failed to queue sync job",
      message,
    });
  }
});

/**
 * GET /api/accounting/sync/stats
 * Retrieves sync queue statistics
 */
accountingRoutes.get(
  "/sync/stats",
  requirePermission("admin:system"),
  async (_req: Request, res: Response) => {
    try {
      const stats = await getSyncQueueStats();
      return res.json(stats);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return res.status(500).json({
        error: "Failed to fetch sync queue stats",
        message,
      });
    }
  },
);

/**
 * GET /api/accounting/sync/:jobId
 * Fetches status of a queued sync job
 */
accountingRoutes.get("/sync/:jobId", async (req: Request, res: Response) => {
  const { jobId } = req.params;

  try {
    const job = await getSyncJobById(jobId);

    if (!job) {
      return res.status(404).json({ error: `Sync job not found: ${jobId}` });
    }

    if (job.data.userId !== req.jwtUser?.userId) {
      return res.status(404).json({ error: `Sync job not found: ${jobId}` });
    }

    const state = await job.getState();
    const result = job.returnvalue;

    return res.json({
      jobId: job.id,
      status: state,
      attemptsMade: job.attemptsMade,
      data: {
        syncId: job.data.syncId,
        transactionId: job.data.transactionId,
        platform: job.data.platform,
      },
      ...(result && { result }),
      ...(job.failedReason && { failedReason: job.failedReason }),
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({
      error: "Failed to fetch sync job status",
      message,
    });
  }
});
