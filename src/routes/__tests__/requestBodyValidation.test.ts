/**
 * Integration checks that request bodies are schema-validated before they
 * reach business logic on routes that previously trusted req.body.
 */
import express, { NextFunction, Request, Response } from "express";
import request from "supertest";
import { createHmac } from "crypto";

const passthrough = (req: Request, _res: Response, next: NextFunction) => {
  (req as any).user = { id: "admin-1", role: "admin" };
  (req as any).jwtUser = { userId: "admin-1", role: "admin" };
  next();
};

jest.mock("../../middleware/auth", () => ({
  requireAuth: passthrough,
  requireAdmin: passthrough,
  authenticateToken: passthrough,
}));

const mockUpdateSettings = jest.fn();
jest.mock("../../utils/settingsPanel", () => {
  const actual = jest.requireActual("../../utils/settingsPanel");
  return { ...actual, updateSettings: (...args: unknown[]) => mockUpdateSettings(...args) };
});

const mockPolicyUpdate = jest.fn();
jest.mock("../../models/webhookRetryPolicy", () => ({
  WebhookRetryPolicyModel: jest.fn().mockImplementation(() => ({
    update: (...args: unknown[]) => mockPolicyUpdate(...args),
    create: jest.fn(),
    findByMerchantId: jest.fn(),
    delete: jest.fn(),
  })),
}));

const mockFindById = jest.fn();
const mockUpdateStatus = jest.fn();
jest.mock("../../models/transaction", () => ({
  TransactionStatus: { Pending: "pending", Completed: "completed", Failed: "failed", Cancelled: "cancelled" },
  TransactionModel: jest.fn().mockImplementation(() => ({
    findById: (...a: unknown[]) => mockFindById(...a),
    updateStatus: (...a: unknown[]) => mockUpdateStatus(...a),
  })),
}));

const mockPurge = jest.fn();
jest.mock("../../services/gdprService", () => ({
  GDPRService: jest.fn().mockImplementation(() => ({
    purgeUserData: (...a: unknown[]) => mockPurge(...a),
  })),
}));
jest.mock("../../utils/log-audit-event", () => ({ logAuditEvent: jest.fn() }));

import settingsRouter from "../settings";
import { makerCheckerRoutes } from "../makerChecker";
import { webhookRetryPolicyRoutes } from "../webhookRetryPolicies";
import webhooksRouter from "../webhooks";
import privacyController from "../../controllers/privacyController";

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as any).user = { id: "admin-1", role: "admin" };
    next();
  });
  a.use("/settings", settingsRouter);
  a.use("/admin", makerCheckerRoutes);
  a.use("/retry", webhookRetryPolicyRoutes);
  a.use("/webhooks", webhooksRouter);
  a.post("/forget", privacyController.rightToBeForgettenEndpoint);
  a.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  });
  return a;
}

beforeEach(() => jest.clearAllMocks());

describe("PATCH /settings", () => {
  it("rejects notifications: null with 400 instead of crashing", async () => {
    const res = await request(app()).patch("/settings").send({ notifications: null });
    expect(res.status).toBe(400);
    expect(mockUpdateSettings).not.toHaveBeenCalled();
  });

  it("strips server-managed `version` from the patch", async () => {
    mockUpdateSettings.mockReturnValue({ settings: {} });
    await request(app()).patch("/settings").send({ theme: "dark", version: 9999 });
    expect(mockUpdateSettings).toHaveBeenCalledTimes(1);
    const patch = mockUpdateSettings.mock.calls[0][1];
    expect(patch).toEqual({ theme: "dark" });
  });
});

describe("POST /admin/actions (maker-checker)", () => {
  it("rejects a non-object payload", async () => {
    const res = await request(app())
      .post("/admin/actions")
      .send({ action_type: "manual_credit", payload: ["x"] });
    expect(res.status).toBe(400);
  });

  it("rejects an unknown action_type", async () => {
    const res = await request(app())
      .post("/admin/actions")
      .send({ action_type: "drop_tables", payload: {} });
    expect(res.status).toBe(400);
  });

  it("accepts a valid action", async () => {
    const res = await request(app())
      .post("/admin/actions")
      .send({ action_type: "freeze_account", payload: { userId: "u1" } });
    expect(res.status).toBe(201);
  });
});

describe("PATCH /retry/:merchantId", () => {
  it("enforces the same bounds as create (previously unchecked)", async () => {
    const res = await request(app()).patch("/retry/m1").send({ maxAttempts: 100000 });
    expect(res.status).toBe(400);
    expect(mockPolicyUpdate).not.toHaveBeenCalled();
  });

  it("rejects non-numeric values", async () => {
    const res = await request(app()).patch("/retry/m1").send({ baseDelayMs: { $gt: 0 } });
    expect(res.status).toBe(400);
  });
});

describe("POST /webhooks (inbound)", () => {
  const secret = "test-secret";
  const sign = (body: unknown) =>
    "sha256=" + createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex");

  beforeAll(() => {
    process.env.WEBHOOK_SECRET = secret;
  });

  it("rejects a status outside the documented set before touching the DB", async () => {
    const body = { event_type: "transaction.completed", transaction_id: "t1", status: "clawed_back" };
    const res = await request(app())
      .post("/webhooks")
      .set("x-webhook-signature", sign(body))
      .send(body);
    // 401 would mean the signature check failed; we want validation to fail.
    expect(res.status).toBe(400);
    expect(mockFindById).not.toHaveBeenCalled();
    expect(mockUpdateStatus).not.toHaveBeenCalled();
  });
});

describe("POST /forget (GDPR erasure)", () => {
  it.each([["false"], [1], ["yes"], [{}]])(
    "does not purge when confirmed is %p",
    async (confirmed) => {
      const res = await request(app()).post("/forget").send({ confirmed });
      expect(res.status).toBe(400);
      expect(mockPurge).not.toHaveBeenCalled();
    },
  );

  it("purges when confirmed is true", async () => {
    const res = await request(app()).post("/forget").send({ confirmed: true });
    expect(res.status).toBe(200);
    expect(mockPurge).toHaveBeenCalledWith("admin-1");
  });
});
