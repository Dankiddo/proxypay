import { Request, Response } from "express";
import { AMLAlertModel, AMLAlertFilter } from "../models/amlAlert";
import { TransactionModel } from "../models/transaction";
import { UserModel } from "../models/users";
import { parseRequestPagination } from "../middleware/pagination";
import { PaginationError, createCursor } from "../utils/pagination";
import { z } from "zod";
import { parseBody } from "../middleware/validation";

const ReviewAmlAlertSchema = z.object({
  status: z.enum(["reviewed", "dismissed"]),
  reviewNotes: z.string().max(5000).optional(),
});

const amlAlertModel = new AMLAlertModel();
const transactionModel = new TransactionModel();
const userModel = new UserModel();

/**
 * List AML alerts with filtering and pagination
 * GET /api/audit/aml/alerts
 * Query params: status, userId, severity, startDate, endDate, limit, offset
 */
export const listAmlAlertsForAudit = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { status, userId, severity, startDate, endDate } = req.query;

    const validStatuses = ["pending_review", "reviewed", "dismissed"] as const;
    const validSeverities = ["medium", "high"] as const;

    const pagination = parseRequestPagination(req, res);
    if (!pagination) {
      return;
    }

    const filter: AMLAlertFilter = {
      limit: pagination.limit,
      offset: pagination.offset,
      before: typeof req.query.before === "string" ? req.query.before : undefined,
      after: typeof req.query.after === "string" ? req.query.after : undefined,
    };

    if (status && typeof status === "string") {
      if (!validStatuses.includes(status as any)) {
        res.status(400).json({
          error: "Invalid status",
          message: "Status must be one of: pending_review, reviewed, dismissed",
        });
        return;
      }
      filter.status = status as any;
    }

    if (userId && typeof userId === "string") {
      filter.userId = userId;
    }

    if (severity && typeof severity === "string") {
      if (!validSeverities.includes(severity as any)) {
        res.status(400).json({
          error: "Invalid severity",
          message: "Severity must be one of: medium, high",
        });
        return;
      }
      filter.severity = severity as any;
    }

    if (startDate && typeof startDate === "string") {
      const parsed = new Date(startDate);
      if (isNaN(parsed.getTime())) {
        res.status(400).json({ error: "Invalid startDate format" });
        return;
      }
      filter.startDate = parsed;
    }

    if (endDate && typeof endDate === "string") {
      const parsed = new Date(endDate);
      if (isNaN(parsed.getTime())) {
        res.status(400).json({ error: "Invalid endDate format" });
        return;
      }
      filter.endDate = parsed;
    }

    const result = await amlAlertModel.list(filter);

    const limitVal = filter.limit ?? 50;
    const paginationMeta: any = {
      total: result.total,
      limit: limitVal,
    };

    if (filter.before || filter.after) {
      paginationMeta.before = result.alerts.length
        ? createCursor(result.alerts[0].createdAt, result.alerts[0].id)
        : null;
      paginationMeta.after = result.alerts.length
        ? createCursor(
            result.alerts[result.alerts.length - 1].createdAt,
            result.alerts[result.alerts.length - 1].id,
          )
        : null;
      paginationMeta.hasMore = result.hasMore ?? false;
    } else {
      paginationMeta.offset = filter.offset ?? 0;
      paginationMeta.hasMore = result.hasMore ?? false;
    }

    res.json({
      data: result.alerts,
      pagination: paginationMeta,
      summary: {
        pendingReview: result.pendingReview,
      },
    });
  } catch (error) {
    if (error instanceof PaginationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error("Failed to list AML alerts for audit:", error);
    res.status(500).json({ error: "Failed to list AML alerts" });
  }
};

/**
 * Get detailed AML alert with transaction and user context
 * GET /api/audit/aml/alerts/:alertId
 */
export const getAmlAlertDetails = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { alertId } = req.params;

    const alert = await amlAlertModel.findById(alertId);
    if (!alert) {
      res.status(404).json({ error: "AML alert not found" });
      return;
    }

    // Fetch related transaction
    const transaction = await transactionModel.findById(alert.transactionId);
    if (!transaction) {
      res.status(404).json({ error: "Related transaction not found" });
      return;
    }

    // Fetch user details
    const user = await userModel.findById(alert.userId);

    // Fetch review history
    const reviewHistory = await amlAlertModel.getReviewHistory(alertId);

    res.json({
      alert,
      transaction: {
        id: transaction.id,
        referenceNumber: transaction.referenceNumber,
        type: transaction.type,
        amount: transaction.amount,
        phoneNumber: transaction.phoneNumber,
        provider: transaction.provider,
        status: transaction.status,
        createdAt: transaction.createdAt,
        tags: transaction.tags,
        metadata: transaction.metadata,
      },
      user: user
        ? {
            id: user.id,
            phoneNumber: user.phoneNumber,
            kycLevel: user.kycLevel,
          }
        : null,
      reviewHistory,
    });
  } catch (error) {
    console.error("Failed to get AML alert details:", error);
    res.status(500).json({ error: "Failed to get AML alert details" });
  }
};

/**
 * Review an AML alert (update status)
 * PATCH /api/audit/aml/alerts/:alertId/review
 * Body: { status: "reviewed" | "dismissed", reviewNotes?: string }
 */
export const reviewAmlAlert = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { alertId } = req.params;
    const body = parseBody(ReviewAmlAlertSchema, req, res);
    if (!body) return;
    const { status, reviewNotes } = body;

    if (!req.jwtUser?.userId) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const validStatuses = ["reviewed", "dismissed"];
    if (!status || !validStatuses.includes(status)) {
      res.status(400).json({
        error: "Invalid status",
        message: "Status must be one of: reviewed, dismissed",
      });
      return;
    }

    if (reviewNotes !== undefined && typeof reviewNotes !== "string") {
      res.status(400).json({
        error: "Invalid reviewNotes",
        message: "reviewNotes must be a string",
      });
      return;
    }

    const updated = await amlAlertModel.review(
      alertId,
      {
        status,
        reviewedBy: req.jwtUser.userId,
        reviewNotes,
      },
      req.jwtUser.userId,
    );

    if (!updated) {
      res.status(404).json({ error: "AML alert not found" });
      return;
    }

    res.json({
      message: "AML alert reviewed successfully",
      alert: updated,
    });
  } catch (error) {
    console.error("Failed to review AML alert:", error);
    res.status(500).json({ error: "Failed to review AML alert" });
  }
};

/**
 * Search AML alerts by user ID with intensity (severity) filter
 * GET /api/audit/aml/alerts/search
 * Query params: userId (required), intensity (optional: medium|high)
 */
export const searchAmlAlertsByUser = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { userId, intensity } = req.query;

    if (!userId || typeof userId !== "string") {
      res.status(400).json({
        error: "Missing userId",
        message: "userId query parameter is required",
      });
      return;
    }

    const pagination = parseRequestPagination(req, res);
    if (!pagination) {
      return;
    }

    const filter: AMLAlertFilter = {
      userId,
      limit: pagination.limit,
      offset: pagination.offset,
      before: typeof req.query.before === "string" ? req.query.before : undefined,
      after: typeof req.query.after === "string" ? req.query.after : undefined,
    };

    if (intensity && typeof intensity === "string") {
      const validIntensities = ["medium", "high"];
      if (!validIntensities.includes(intensity)) {
        res.status(400).json({
          error: "Invalid intensity",
          message: "Intensity must be one of: medium, high",
        });
        return;
      }
      filter.severity = intensity as "medium" | "high";
    }

    const result = await amlAlertModel.list(filter);

    const limitVal = filter.limit ?? 50;
    const paginationMeta: any = {
      total: result.total,
      limit: limitVal,
    };

    if (filter.before || filter.after) {
      paginationMeta.before = result.alerts.length
        ? createCursor(result.alerts[0].createdAt, result.alerts[0].id)
        : null;
      paginationMeta.after = result.alerts.length
        ? createCursor(
            result.alerts[result.alerts.length - 1].createdAt,
            result.alerts[result.alerts.length - 1].id,
          )
        : null;
      paginationMeta.hasMore = result.hasMore ?? false;
    } else {
      paginationMeta.offset = filter.offset ?? 0;
      paginationMeta.hasMore = result.hasMore ?? false;
    }

    res.json({
      data: result.alerts,
      pagination: paginationMeta,
      pendingReview: result.pendingReview,
    });
  } catch (error) {
    if (error instanceof PaginationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error("Failed to search AML alerts by user:", error);
    res.status(500).json({ error: "Failed to search AML alerts" });
  }
};

/**
 * Get AML dashboard statistics
 * GET /api/audit/aml/stats
 */
export const getAmlDashboardStats = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { startDate, endDate } = req.query;

    const filter: AMLAlertFilter = {};

    if (startDate && typeof startDate === "string") {
      filter.startDate = new Date(startDate);
    }

    if (endDate && typeof endDate === "string") {
      filter.endDate = new Date(endDate);
    }

    // Get all alerts for the period
    const allAlerts = await amlAlertModel.list(filter);

    // Get breakdown by status
    const pendingResult = await amlAlertModel.list({
      ...filter,
      status: "pending_review",
    });
    const reviewedResult = await amlAlertModel.list({
      ...filter,
      status: "reviewed",
    });
    const dismissedResult = await amlAlertModel.list({
      ...filter,
      status: "dismissed",
    });

    // Get breakdown by severity
    const highSeverityResult = await amlAlertModel.list({
      ...filter,
      severity: "high",
    });
    const mediumSeverityResult = await amlAlertModel.list({
      ...filter,
      severity: "medium",
    });

    res.json({
      summary: {
        total: allAlerts.total,
        pendingReview: pendingResult.total,
        reviewed: reviewedResult.total,
        dismissed: dismissedResult.total,
        highSeverity: highSeverityResult.total,
        mediumSeverity: mediumSeverityResult.total,
      },
      period: {
        startDate: filter.startDate?.toISOString() || null,
        endDate: filter.endDate?.toISOString() || null,
      },
    });
  } catch (error) {
    console.error("Failed to get AML dashboard stats:", error);
    res.status(500).json({ error: "Failed to get AML dashboard stats" });
  }
};

/**
 * Manually trigger SAR generation for an alert
 * POST /api/audit/aml/alerts/:alertId/sar
 */
export const markAlertForSAR = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { alertId } = req.params;
    const { generateSAR } = await import("../compliance/sar.js");

    const alert = await amlAlertModel.findById(alertId);
    if (!alert) {
      res.status(404).json({ error: "AML alert not found" });
      return;
    }

    const { pdfUrl, xmlUrl } = await generateSAR(alert.userId, alertId);

    // Record the action in review notes
    await amlAlertModel.review(
      alertId,
      {
        status: "reviewed",
        reviewedBy: req.jwtUser?.userId || "system",
        reviewNotes: `[SAR GENERATED] Manual SAR export triggered. PDF: ${pdfUrl}, XML: ${xmlUrl}`,
      },
      req.jwtUser?.userId || "system",
    );

    res.json({
      message: "SAR reports generated successfully",
      pdfUrl,
      xmlUrl,
    });
  } catch (error) {
    console.error("Failed to mark alert for SAR:", error);
    res.status(500).json({ error: "Failed to generate SAR reports" });
  }
};
