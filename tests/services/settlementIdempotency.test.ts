jest.mock("../../src/config/database", () => ({ pool: { connect: jest.fn(), query: jest.fn() } }));

import {
  LedgerService,
  SettlementIdempotencyConflictError,
  settlementRequestHash,
} from "../../src/services/ledgerService";

const entries = [
  { account_code: "1100", debit_amount: 100 },
  { account_code: "2000", credit_amount: 100 },
];

function makeService(existingRows: any[]) {
  const queries: string[] = [];
  const client = {
    query: jest.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.includes("FROM settlement_postings")) {
        return { rows: existingRows, rowCount: existingRows.length };
      }
      if (sql.includes("post_transaction")) {
        return { rows: [
          { entry_id: "e1", account_code: "1100", debit: "100", credit: "0" },
          { entry_id: "e2", account_code: "2000", debit: "0", credit: "100" },
        ], rowCount: 2 };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn(),
  };
  const pool = { connect: jest.fn().mockResolvedValue(client) };
  return { service: new LedgerService(pool as any), client, queries };
}

describe("postSettlement idempotency (#1128)", () => {
  it("posts once and records (settlement_id, idempotency_key)", async () => {
    const { service, queries } = makeService([]);
    const result = await service.postSettlement("s1", "k1", "REF1", "Settlement", entries);
    expect(result.replayed).toBe(false);
    expect(result.entries).toHaveLength(2);
    expect(queries.some((q) => q.includes("INSERT INTO settlement_postings"))).toBe(true);
  });

  it("replays the original result without posting again", async () => {
    const hash = settlementRequestHash({
      referenceNumber: "REF1", description: "Settlement", entries, transactionId: null,
    });
    const stored = [{ entry_id: "e1", account_code: "1100", debit: 100, credit: 0 }];
    const { service, queries } = makeService([{ request_hash: hash, result: { entries: stored } }]);
    const result = await service.postSettlement("s1", "k1", "REF1", "Settlement", entries);
    expect(result).toEqual({ entries: stored, replayed: true });
    expect(queries.some((q) => q.includes("post_transaction"))).toBe(false);
  });

  it("rejects the same key with a different payload", async () => {
    const { service } = makeService([{ request_hash: "different", result: { entries: [] } }]);
    await expect(
      service.postSettlement("s1", "k1", "REF1", "Settlement", entries),
    ).rejects.toBeInstanceOf(SettlementIdempotencyConflictError);
  });

  it("requires an idempotency key", async () => {
    const { service } = makeService([]);
    await expect(
      service.postSettlement("s1", "", "REF1", "Settlement", entries),
    ).rejects.toThrow(/idempotencyKey is required/);
  });
});
