import { Router, Request, Response, NextFunction } from "express";
import { logger } from "../utils/logger";
import {
  cancelTransactionHandler,
  depositHandler,
  getTransactionHandler,
  getTransactionHistoryHandler,
  listAmlAlertsHandler,
  patchMetadataHandler,
  reviewAmlAlertHandler,
  searchTransactionsHandler,
  updateNotesHandler,
  updateMetadataHandler,
  deleteMetadataKeysHandler,
  searchByMetadataHandler,
  withdrawHandler,
} from "../controllers/transactionController";
import { validateTransaction } from "../middleware/validateTransaction";
import { normalizeProvider } from "../middleware/normalizeProvider";
import { validateNetworkMiddleware } from "../middleware/validateNetworkMiddleware";
import { TimeoutPresets, haltOnTimedout } from "../middleware/timeout";
import { authenticateToken } from "../middleware/auth";
import { cancelTransactionRateLimiter } from "../middleware/rateLimit";
import { checkAccountStatusStrict } from "../middleware/checkAccountStatus";
import { geolocateMiddleware } from "../middleware/geolocate";
import { geoFencingMiddleware } from "../middleware/geoFencing";
import { TransactionModel, TransactionStatus } from "../models/transaction";
import { generateTransactionPdfBuffer } from "../services/pdfReceipt";
import { generateShareToken, verifyShareToken } from "../utils/share";
import { createExportRoutes } from "./export";
import {
  previewTransactionHandler,
  validateTransactionPreview,
} from "../controllers/transactionPreviewController";
import { ERROR_CODES } from "../constants/errorCodes";
import { createError } from "../middleware/errorHandler";
import { requirePermission } from "../middleware/rbac";
import { z } from "zod";
import { validateRequest } from "../middleware/validation";

const ShareReceiptSchema = z.object({
  expiresIn: z.coerce.number().finite().optional(),
});
import { transactionReversalService } from "../services/transactionReversalService";
import { MAX_TRANSACTION_AMOUNT } from "../config/limits";

export const transactionRoutes = Router();
transactionRoutes.use(createExportRoutes());

const transactionModel = new TransactionModel();

/**
 * Validate that a transaction amount is a positive finite number within the
 * configured upper bound. Rejects values that could overflow or bypass
 * business logic limits before they reach any handler.
 */
const validateAmountBounds = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  const rawAmount = req.body?.amount;
  const amount = typeof rawAmount === "string" ? Number(rawAmount) : rawAmount;

  if (
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    res.status(400).json({
      error: "Invalid transaction amount",
      code: ERROR_CODES.VALIDATION_ERROR,
      details: { amount: "Amount must be a positive finite number" },
    });
    return;
  }

  if (amount > MAX_TRANSACTION_AMOUNT) {
    res.status(400).json({
      error: "Transaction amount exceeds maximum allowed",
      code: ERROR_CODES.VALIDATION_ERROR,
      details: {
        amount: `Amount must not exceed ${MAX_TRANSACTION_AMOUNT}`,
      },
    });
    return;
  }

  next();
};

// Serve a PDF receipt for a single transaction (private - requires auth)
transactionRoutes.get(
  "/:id/receipt",
  TimeoutPresets.quick,
  haltOnTimedout,
  authenticateToken,
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { download } = req.query;

      const transaction = await transactionModel.findById(id);
      if (!transaction)
        throw createError(ERROR_CODES.NOT_FOUND, "Transaction not found", {
          error: "Transaction not found",
        });

      const pdf = await generateTransactionPdfBuffer(transaction);

      res.setHeader("Content-Type", "application/pdf");
      const filename = `receipt-${transaction.referenceNumber}.pdf`;
      if (download && String(download) !== "0") {
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${filename}"`,
        );
      } else {
        res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
      }

      res.status(200).send(pdf);
    } catch (err) {
      logger.error({ err }, "Failed to generate receipt PDF");
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to generate receipt PDF",
        {
          error: "Failed to generate receipt PDF",
        },
      );
    }
  },
);

transactionRoutes.get(
  "/:id/invoice",
  TimeoutPresets.quick,
  haltOnTimedout,
  authenticateToken,
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { download } = req.query;

      const transaction = await transactionModel.findById(id);
      if (!transaction)
        return res.status(404).json({ error: "Transaction not found" });

      // Only the transaction owner or an admin may download the invoice.
      const requesterRole = req.userRole ?? req.jwtUser?.role;
      const isAdmin =
        requesterRole === "admin" || requesterRole === "super-admin";
      if (transaction.userId !== req.jwtUser?.userId && !isAdmin) {
        return res.status(403).json({ error: "Forbidden" });
      }

      if (transaction.status !== TransactionStatus.Completed)
        return res.status(400).json({
          error: "Invoice download is available only for completed transactions",
        });

      const pdf = await generateTransactionPdfBuffer(transaction, {
        title: "Invoice",
      });

      res.setHeader("Content-Type", "application/pdf");
      const filename = `invoice-${transaction.referenceNumber}.pdf`;
      if (download && String(download) === "0") {
        res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
      } else {
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${filename}"`,
        );
      }

      res.status(200).send(pdf);
    } catch (err) {
      logger.error({ err }, "Failed to generate invoice PDF");
      res.status(500).json({ error: "Failed to generate invoice PDF" });
    }
  },
);

const DEFAULT_SHARE_TOKEN_EXPIRY = 60 * 60; // 1 hour
const MAX_SHARE_TOKEN_EXPIRY = 7 * 24 * 60 * 60; // 7 days

// Create a shareable URL (public or private) for a transaction receipt
transactionRoutes.post(
  "/:id/receipt/share",
  TimeoutPresets.quick,
  haltOnTimedout,
  authenticateToken,
  validateRequest(ShareReceiptSchema),
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const requestedExpiry = Number(
        req.body?.expiresIn ?? DEFAULT_SHARE_TOKEN_EXPIRY,
      );
      // Cap the lifetime so callers can't mint effectively non-expiring links;
      // fall back to the default for missing/invalid/non-positive values.
      const expiresIn =
        Number.isFinite(requestedExpiry) && requestedExpiry > 0
          ? Math.min(requestedExpiry, MAX_SHARE_TOKEN_EXPIRY)
          : DEFAULT_SHARE_TOKEN_EXPIRY;
      const transaction = await transactionModel.findById(id);
      if (!transaction)
        throw createError(ERROR_CODES.NOT_FOUND, "Transaction not found", {
          error: "Transaction not found",
        });
      const token = generateShareToken(id, expiresIn);
      const host = req.get("host") || "";
      const protocol = req.protocol;
      const url = `${protocol}://${host}/api/transactions/shared/receipt/${token}`;

      res.json({
        url,
        expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
      });
    } catch (err) {
      logger.error({ err }, "Failed to create shareable receipt URL");
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to create shareable receipt URL",
        {
          error: "Failed to create shareable receipt URL",
        },
      );
    }
  },
);

// Public endpoint: accept a share token and serve the receipt PDF
transactionRoutes.get(
  "/shared/receipt/:token",
  TimeoutPresets.quick,
  haltOnTimedout,
  async (req: Request, res: Response) => {
    try {
      const { token } = req.params;
      const payload = verifyShareToken(token);
      const transaction = await transactionModel.findById(payload.id);
      if (!transaction)
        throw createError(ERROR_CODES.NOT_FOUND, "Transaction not found", {
          error: "Transaction not found",
        });

      const pdf = await generateTransactionPdfBuffer(transaction);
      const filename = `receipt-${transaction.referenceNumber}.pdf`;
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${filename}"`,
      );
      res.status(200).send(pdf);
    } catch (err) {
      logger.error({ err }, "Invalid or expired share token");
      throw createError(
        ERROR_CODES.TOKEN_EXPIRED,
        "Invalid or expired share token",
        {
          error: "Invalid or expired share token",
        },
      );
    }
  },
);

// Preview a transaction before submission — simulates fees/limits, creates nothing.
transactionRoutes.post(
  "/preview",
  authenticateToken,
  checkAccountStatusStrict,
  geoFencingMiddleware,
  TimeoutPresets.quick,
  haltOnTimedout,
  normalizeProvider,
  validateTransactionPreview,
  validateNetworkMiddleware,
  previewTransactionHandler,
);

transactionRoutes.get(
  "/",
  authenticateToken,
  TimeoutPresets.quick,
  haltOnTimedout,
  getTransactionHistoryHandler,
);

transactionRoutes.get(
  "/search",
  authenticateToken,
  TimeoutPresets.quick,
  haltOnTimedout,
  searchTransactionsHandler,
);

transactionRoutes.get(
  "/aml/alerts",
  authenticateToken,
  TimeoutPresets.quick,
  haltOnTimedout,
  listAmlAlertsHandler,
);

transactionRoutes.patch(
  "/aml/alerts/:alertId/review",
  authenticateToken,
  TimeoutPresets.quick,
  haltOnTimedout,
  reviewAmlAlertHandler,
);

transactionRoutes.post(
  "/deposit",
  authenticateToken,
  checkAccountStatusStrict,
  geoFencingMiddleware,
  TimeoutPresets.long,
  haltOnTimedout,
  normalizeProvider,
  validateTransaction,
  validateAmountBounds,
  validateNetworkMiddleware,
  geolocateMiddleware,
  depositHandler,
);

transactionRoutes.post(
  "/withdraw",
  authenticateToken,
  checkAccountStatusStrict,
  geoFencingMiddleware,
  TimeoutPresets.long,
  haltOnTimedout,
  normalizeProvider,
  validateTransaction,
  validateAmountBounds,
  validateNetworkMiddleware,
  geolocateMiddleware,
  withdrawHandler,
);

// Metadata mutation endpoints — require authentication and ownership/role guard
transactionRoutes.patch(
  "/:id/notes",
  authenticateToken,
  TimeoutPresets.quick,
  haltOnTimedout,
  updateNotesHandler,
);

transactionRoutes.put(
  "/:id/metadata",
  authenticateToken,
  TimeoutPresets.quick,
  haltOnTimedout,
  updateMetadataHandler,
);

transactionRoutes.patch(
  "/:id/metadata",
  authenticateToken,
  TimeoutPresets.quick,
  haltOnTimedout,
  patchMetadataHandler,
);

transactionRoutes.delete(
  "/:id/metadata",
  authenticateToken,
  TimeoutPresets.quick,
  haltOnTimedout,
  deleteMetadataKeysHandler,
);

transactionRoutes.post(
  "/search/metadata",
  authenticateToken,
  TimeoutPresets.quick,
  haltOnTimedout,
  searchByMetadataHandler,
);
