const mockConsume = jest.fn((..._args: any[]) => Promise.resolve());
const mockAddTransactionJob = jest.fn().mockResolvedValue({ id: "txn-1" });
const mockCapture = jest.fn().mockResolvedValue(undefined);
const mockInitiatePayment = jest.fn();
const mockSendPayment = jest.fn();
const mockTransactionModel = {
  updateStatus: jest.fn().mockResolvedValue(undefined),
  findById: jest.fn(),
  patchMetadata: jest.fn().mockResolvedValue(undefined),
  updateMetadata: jest.fn().mockResolvedValue(undefined),
  incrementRetryCount: jest.fn().mockResolvedValue(undefined),
};

jest.mock("../../src/queue/rabbitmq", () => ({
  EXCHANGES: { TRANSACTIONS: "transactions" },
  ROUTING_KEYS: {},
  QUEUES: { TRANSACTION_PROCESSING: "processing" },
  rabbitMQManager: {
    consume: (...args: any[]) => mockConsume(...args),
    publish: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock("../../src/queue/nats", () => ({ NATS_QUEUE_ENABLED: false }));
jest.mock("../../src/queue/transactionQueue", () => ({
  addTransactionJob: (...args: any[]) => mockAddTransactionJob(...args),
}));
jest.mock("../../src/queue/dlq", () => ({
  capturePersistentFailure: (...args: any[]) => mockCapture(...args),
}));
jest.mock("../../src/models/transaction", () => ({
  TransactionModel: jest.fn(() => mockTransactionModel),
  TransactionStatus: { Pending: "pending", Completed: "completed", Failed: "failed" },
}));
jest.mock("../../src/models/users", () => ({ UserModel: jest.fn(() => ({})) }));
jest.mock("../../src/models/subscription", () => ({ __esModule: true, default: {} }));
jest.mock("../../src/config/database", () => ({ queryRead: jest.fn(), queryWrite: jest.fn() }));
jest.mock("../../src/services/mobilemoney/mobileMoneyService", () => ({
  MobileMoneyService: jest.fn(() => ({
    initiatePayment: (...args: any[]) => mockInitiatePayment(...args),
  })),
}));
jest.mock("../../src/services/stellar/stellarService", () => ({
  StellarService: jest.fn(() => ({
    sendPayment: (...args: any[]) => mockSendPayment(...args),
  })),
}));
jest.mock("../../src/services/stellar/highThroughputService", () => ({
  isServiceInitialized: () => false,
}));
jest.mock("../../src/services/email", () => ({ EmailService: jest.fn(() => ({})) }));
jest.mock("../../src/services/webhook", () => ({
  WebhookService: jest.fn(() => ({})),
  notifyTransactionWebhook: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../src/services/sms", () => ({ smsService: {} }));
jest.mock("../../src/services/push", () => ({ pushNotificationService: {} }));
jest.mock("../../src/services/notificationRouter", () => ({
  notificationRouter: { routeTransactionNotification: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("../../src/utils/circuitBreaker", () => ({
  isCircuitBreakerOpenError: (error: any) => error?.code === "EOPENBREAKER",
}));

import "../../src/queue/worker";

const process_ = mockConsume.mock.calls[0][1] as (data: any) => Promise<void>;
const job = {
  transactionId: "txn-1",
  type: "deposit",
  amount: "10",
  phoneNumber: "+237670000000",
  provider: "mtn",
  stellarAddress: "GTEST",
};
const breakerOpen = Object.assign(new Error("Breaker is open"), { code: "EOPENBREAKER" });

function transactionAgedMs(ageMs: number) {
  mockTransactionModel.findById.mockResolvedValue({
    id: "txn-1",
    createdAt: new Date(Date.now() - ageMs),
    metadata: {},
  });
}

describe("transaction worker SLA", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    process.env = {
      ...originalEnv,
      TRANSACTION_SLA_MS: "3600000",
      PROVIDER_REQUEUE_DELAY_MS: "60000",
      MAX_RETRY_ATTEMPTS: "1",
    };
    mockSendPayment.mockResolvedValue({});
    mockInitiatePayment.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = originalEnv;
  });

  it("requeues during a provider outage while inside the SLA", async () => {
    transactionAgedMs(0);
    mockInitiatePayment.mockRejectedValue(breakerOpen);

    await process_(job);
    jest.advanceTimersByTime(60_000);

    expect(mockAddTransactionJob).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: "txn-1", isProviderRequeue: true }),
      { jobId: "txn-1" },
    );
    expect(mockTransactionModel.updateStatus).not.toHaveBeenCalled();
  });

  it("fails instead of requeueing past the SLA", async () => {
    transactionAgedMs(3_600_000 - 30_000);
    mockInitiatePayment.mockRejectedValue(breakerOpen);

    await expect(process_(job)).rejects.toThrow(/SLA deadline .* exceeded/);
    jest.advanceTimersByTime(60_000);

    expect(mockAddTransactionJob).not.toHaveBeenCalled();
    expect(mockTransactionModel.updateStatus).toHaveBeenCalledTimes(1);
    expect(mockTransactionModel.updateStatus).toHaveBeenCalledWith("txn-1", "failed");
  });

  it("fails a requeued job that arrives late without moving any money", async () => {
    transactionAgedMs(3_600_001);

    await expect(process_({ ...job, isProviderRequeue: true })).rejects.toThrow(/SLA deadline/);

    expect(mockSendPayment).not.toHaveBeenCalled();
    expect(mockInitiatePayment).not.toHaveBeenCalled();
    expect(mockTransactionModel.updateStatus).toHaveBeenCalledWith("txn-1", "failed");
    expect(mockCapture.mock.calls[0][0].jobData).toEqual(job);
  });

  it("marks the transaction failed when a Stellar retry would miss the SLA", async () => {
    process.env.MAX_RETRY_ATTEMPTS = "3";
    transactionAgedMs(3_600_000 - 500);
    mockSendPayment.mockRejectedValue(new Error("ETIMEDOUT"));

    await expect(process_(job)).rejects.toThrow(/SLA deadline/);

    expect(mockSendPayment).toHaveBeenCalledTimes(1);
    expect(mockTransactionModel.updateStatus).toHaveBeenCalledWith("txn-1", "failed");
  });

  it("still makes the first attempt for a job delayed by queue backlog", async () => {
    transactionAgedMs(3_600_001);

    await process_(job);

    expect(mockTransactionModel.updateStatus).toHaveBeenCalledWith("txn-1", "completed");
  });
});
