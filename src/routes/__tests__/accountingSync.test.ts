import express from "express";
import request from "supertest";

const mockAddSyncJob = jest.fn();
const mockFindTransactionById = jest.fn();
const mockGetSyncJobById = jest.fn();
const mockGetSyncQueueStats = jest.fn();

jest.mock("../../middleware/auth", () => ({
  authenticateToken: (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
  ) => {
    req.jwtUser = { userId: req.header("x-user-id") ?? "user-1" } as any;
    next();
  },
}));

jest.mock("../../middleware/rbac", () => ({
  requirePermission:
    (permission: string) =>
    (
      req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      if (permission !== "admin:system" || req.header("x-role") !== "admin") {
        return res.status(403).json({ error: "Forbidden" });
      }
      next();
    },
}));

jest.mock("../../models/transaction", () => ({
  TransactionModel: jest.fn().mockImplementation(() => ({
    findById: mockFindTransactionById,
  })),
}));

jest.mock("../../queue/syncQueue", () => ({
  addSyncJob: mockAddSyncJob,
  getSyncJobById: mockGetSyncJobById,
  getSyncQueueStats: mockGetSyncQueueStats,
}));

import { accountingRoutes } from "../accounting";

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/accounting", accountingRoutes);
  return app;
}

describe("accounting sync routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("stores the authenticated user ID with an enqueued job", async () => {
    mockAddSyncJob.mockResolvedValue({ id: "job-1" });
    mockFindTransactionById.mockResolvedValue({
      id: "transaction-1",
      amount: "100.00",
    });

    const response = await request(buildApp())
      .post("/api/accounting/sync")
      .send({
        transactionId: "transaction-1",
        platform: "xero",
        payload: { referenceNumber: "ref-1", amount: "100.00" },
      });

    expect(response.status).toBe(202);
    expect(mockAddSyncJob).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1" }),
    );
  });

  it("does not return another user's job details", async () => {
    const job = {
      id: "job-1",
      data: {
        userId: "user-2",
        syncId: "sync-1",
        transactionId: "transaction-1",
        platform: "xero",
      },
      getState: jest.fn(),
    };
    mockGetSyncJobById.mockResolvedValue(job);

    const response = await request(buildApp())
      .get("/api/accounting/sync/job-1")
      .set("x-user-id", "user-1");

    expect(response.status).toBe(404);
    expect(response.body).not.toHaveProperty("data");
    expect(job.getState).not.toHaveBeenCalled();
  });

  it("allows the owner to read their job status", async () => {
    const job = {
      id: "job-1",
      data: {
        userId: "user-1",
        syncId: "sync-1",
        transactionId: "transaction-1",
        platform: "xero",
      },
      getState: jest.fn().mockResolvedValue("completed"),
      returnvalue: undefined,
      attemptsMade: 1,
    };
    mockGetSyncJobById.mockResolvedValue(job);

    const response = await request(buildApp()).get(
      "/api/accounting/sync/job-1",
    );

    expect(response.status).toBe(200);
    expect(response.body.data.transactionId).toBe("transaction-1");
    expect(job.getState).toHaveBeenCalled();
  });

  it("requires admin permission to view queue statistics", async () => {
    mockGetSyncQueueStats.mockResolvedValue({ waiting: 0, active: 0 });

    const denied = await request(buildApp()).get("/api/accounting/sync/stats");
    expect(denied.status).toBe(403);
    expect(mockGetSyncQueueStats).not.toHaveBeenCalled();

    const allowed = await request(buildApp())
      .get("/api/accounting/sync/stats")
      .set("x-role", "admin");
    expect(allowed.status).toBe(200);
    expect(mockGetSyncQueueStats).toHaveBeenCalledTimes(1);
  });

  it("rejects a transfer amount that does not match the invoice total (#1129)", async () => {
    mockFindTransactionById.mockResolvedValue({
      id: "transaction-1",
      amount: "100.00",
    });

    const response = await request(buildApp())
      .post("/api/accounting/sync")
      .send({
        transactionId: "transaction-1",
        platform: "quickbooks",
        payload: { referenceNumber: "ref-1", amount: "99.99" },
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe("Transfer amount doesn't match invoice");
    expect(mockAddSyncJob).not.toHaveBeenCalled();
  });

  it("rejects a declared invoice total that differs from the transfer amount (#1129)", async () => {
    mockFindTransactionById.mockResolvedValue({
      id: "transaction-1",
      amount: "100.00",
    });

    const response = await request(buildApp())
      .post("/api/accounting/sync")
      .send({
        transactionId: "transaction-1",
        platform: "xero",
        payload: { referenceNumber: "ref-1", amount: "100.00", invoiceTotal: "90.00" },
      });

    expect(response.status).toBe(400);
    expect(mockAddSyncJob).not.toHaveBeenCalled();
  });

  it("returns 404 when the transaction does not belong to the user (#1129)", async () => {
    mockFindTransactionById.mockResolvedValue(null);

    const response = await request(buildApp())
      .post("/api/accounting/sync")
      .send({
        transactionId: "missing",
        platform: "xero",
        payload: { referenceNumber: "ref-1", amount: "100.00" },
      });

    expect(response.status).toBe(404);
    expect(mockAddSyncJob).not.toHaveBeenCalled();
  });
});
