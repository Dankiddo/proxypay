jest.mock("../../config/database", () => ({
  pool: { connect: jest.fn() },
}));

jest.mock("../../utils/logger", () => ({
  error: jest.fn(),
}));

import { pool } from "../../config/database";
import { TransactionService } from "../transactionService";

const mockPool = pool as jest.Mocked<typeof pool>;

describe("TransactionService amount and currency validation", () => {
  const txModel = {
    createTransaction: jest.fn().mockResolvedValue({ id: "transaction-id" }),
  };
  let service: TransactionService;
  let client: {
    query: jest.Mock;
    release: jest.Mock;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    service = new TransactionService(txModel as any);
    client = {
      query: jest.fn(async (query: string) => {
        if (query.includes("SELECT id, balance")) {
          return { rows: [{ balance: "1000" }] };
        }
        if (query.includes("SELECT fee_fixed, fee_percent")) {
          return { rows: [] };
        }
        return { rows: [], rowCount: 1 };
      }),
      release: jest.fn(),
    };
    mockPool.connect.mockResolvedValue(client as any);
  });

  it("rejects negative withdrawal amounts before opening a database connection", async () => {
    await expect(
      service.withdraw({
        userId: "user-id",
        amount: -1,
        currency: "USD",
      }),
    ).rejects.toThrow("Amount cannot be negative");

    expect(mockPool.connect).not.toHaveBeenCalled();
  });

  it("normalizes the currency for the fee lookup and saved transaction", async () => {
    await service.withdraw({
      userId: "user-id",
      amount: 100,
      currency: "usd",
    });

    const feeLookup = client.query.mock.calls.find(([query]) =>
      query.includes("SELECT fee_fixed, fee_percent"),
    );
    expect(feeLookup?.[1]).toEqual(["USD"]);
    expect(feeLookup?.[0]).toContain("UPPER(currency) = $1");
    expect(txModel.createTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        currency: "USD",
        metadata: expect.objectContaining({ currency: "USD" }),
      }),
    );
  });
});
