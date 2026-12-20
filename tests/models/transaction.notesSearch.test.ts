/**
 * Notes are encrypted at rest, so notes search must go through keyed word
 * digests (notes_search_tokens) rather than to_tsvector() over ciphertext.
 */

const mockQueryWrite = jest.fn();
const mockQueryRead = jest.fn();

jest.mock("../../src/config/database", () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  queryRead: (...args: unknown[]) => mockQueryRead(...args),
  queryWrite: (...args: unknown[]) => mockQueryWrite(...args),
}));

jest.mock("../../src/utils/encryption", () => ({
  encrypt: (value: unknown) => (value == null ? value : `enc(${value})`),
  decrypt: (value: unknown) =>
    typeof value === "string" ? value.replace(/^enc\((.*)\)$/s, "$1") : value,
  hashSearchValue: (value: string) => `hash:${value}`,
}));

jest.mock("../../src/services/transactionStatusWorkflowService", () => ({
  transactionStatusWorkflowService: { validateBaseTransition: jest.fn() },
}));

jest.mock("../../src/services/cachedTransactionService", () => ({
  CachedTransactionInvalidation: {
    invalidateUserCaches: jest.fn(async () => undefined),
    invalidateProviderStats: jest.fn(async () => undefined),
    invalidateGeneralStats: jest.fn(async () => undefined),
  },
}));

jest.mock("../../src/graphql/redisPubSub", () => ({
  getRedisPubSub: jest.fn(() => ({ publish: jest.fn() })),
}));

jest.mock("../../src/websocket", () => ({
  WebSocketManager: { getInstance: jest.fn(() => null) },
}));

import {
  InvalidNotesSearchQueryError,
  TransactionModel,
  notesSearchTokens,
  tokenizeNotes,
} from "../../src/models/transaction";

describe("notes search tokens", () => {
  it("normalizes case, punctuation and duplicates", () => {
    expect(tokenizeNotes("Refund, REFUND! customer-called x")).toEqual([
      "refund",
      "customer",
      "called",
    ]);
  });

  it("handles non-ASCII words", () => {
    expect(tokenizeNotes("Remboursement Évalué")).toEqual([
      "remboursement",
      "évalué",
    ]);
  });

  it("hashes words with a notes-specific prefix", () => {
    expect(notesSearchTokens("Refund pending")).toEqual([
      "hash:notes:refund",
      "hash:notes:pending",
    ]);
  });

  it("returns no tokens for empty notes", () => {
    expect(notesSearchTokens(null)).toEqual([]);
    expect(notesSearchTokens("")).toEqual([]);
  });
});

describe("TransactionModel notes search", () => {
  const model = new TransactionModel();

  beforeEach(() => {
    jest.clearAllMocks();
    mockQueryRead.mockResolvedValue({ rows: [] });
    mockQueryWrite.mockResolvedValue({ rows: [{}], rowCount: 1 });
  });

  it("searches the token columns instead of to_tsvector over ciphertext", async () => {
    await model.searchByNotes("Customer refund");

    const [sql, params] = mockQueryRead.mock.calls[0];
    expect(sql).not.toMatch(/to_tsvector/);
    expect(sql).toMatch(/notes_search_tokens @> \$1::text\[\]/);
    expect(sql).toMatch(/admin_notes_search_tokens @> \$1::text\[\]/);
    expect(params).toEqual([["hash:notes:customer", "hash:notes:refund"]]);
  });

  it("rejects queries with no searchable words instead of silently returning nothing", async () => {
    await expect(model.searchByNotes("  !! ")).rejects.toBeInstanceOf(
      InvalidNotesSearchQueryError,
    );
    expect(mockQueryRead).not.toHaveBeenCalled();
  });

  it("stores tokens computed from plaintext when notes are updated", async () => {
    await model.updateNotes("tx-1", "Customer refund");

    const [sql, params] = mockQueryWrite.mock.calls[0];
    expect(sql).toMatch(/notes_search_tokens = \$2/);
    expect(params).toEqual([
      "enc(Customer refund)",
      ["hash:notes:customer", "hash:notes:refund"],
      "tx-1",
    ]);
  });

  it("stores tokens computed from plaintext when admin notes are updated", async () => {
    await model.updateAdminNotes("tx-1", "Escalated");

    const [sql, params] = mockQueryWrite.mock.calls[0];
    expect(sql).toMatch(/admin_notes_search_tokens = \$2/);
    expect(params[1]).toEqual(["hash:notes:escalated"]);
  });

  it("backfills tokens from decrypted notes", async () => {
    mockQueryWrite
      .mockResolvedValueOnce({
        rows: [{ id: "tx-1", notes: "enc(Late fee)", admin_notes: null }],
      })
      .mockResolvedValue({ rows: [], rowCount: 1 });

    const result = await model.backfillNotesSearchTokens(10);

    expect(result).toEqual({ processed: 1, lastId: "tx-1" });
    const [, params] = mockQueryWrite.mock.calls[1];
    expect(params).toEqual([
      ["hash:notes:late", "hash:notes:fee"],
      [],
      "tx-1",
    ]);
  });

  it("reindexes rows flagged stale and clears the flag only if notes are unchanged", async () => {
    mockQueryWrite
      .mockResolvedValueOnce({
        rows: [
          { id: "tx-1", notes: "enc(Vault deposit)", admin_notes: null },
          { id: "tx-2", notes: null, admin_notes: "enc(Escalated)" },
        ],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      // tx-2's notes changed concurrently: the guarded UPDATE matches nothing.
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const result = await model.reindexStaleNotesSearchTokens(10);

    expect(result).toEqual({
      processed: 2,
      reindexed: 1,
      failed: 0,
      lastId: "tx-2",
    });
    const [selectSql, selectParams] = mockQueryWrite.mock.calls[0];
    expect(selectSql).toMatch(/WHERE notes_search_tokens_stale/);
    expect(selectParams).toEqual([null, 10]);

    const [updateSql, updateParams] = mockQueryWrite.mock.calls[1];
    expect(updateSql).toMatch(/notes_search_tokens_stale = false/);
    expect(updateSql).toMatch(/notes IS NOT DISTINCT FROM \$4/);
    expect(updateParams).toEqual([
      ["hash:notes:vault", "hash:notes:deposit"],
      [],
      "tx-1",
      "enc(Vault deposit)",
      null,
    ]);
  });

  it("skips rows whose notes cannot be decrypted and leaves them flagged", async () => {
    const encryption = jest.requireMock("../../src/utils/encryption");
    const originalDecrypt = encryption.decrypt;
    encryption.decrypt = (value: unknown) => {
      if (value === "corrupt") throw new Error("PII decryption failed");
      return originalDecrypt(value);
    };
    try {
      mockQueryWrite
        .mockResolvedValueOnce({
          rows: [
            { id: "tx-1", notes: "corrupt", admin_notes: null },
            { id: "tx-2", notes: "enc(Late fee)", admin_notes: null },
          ],
        })
        .mockResolvedValue({ rows: [], rowCount: 1 });

      const result = await model.reindexStaleNotesSearchTokens(10);

      expect(result).toEqual({
        processed: 2,
        reindexed: 1,
        failed: 1,
        lastId: "tx-2",
      });
      // One SELECT and one UPDATE (for tx-2 only).
      expect(mockQueryWrite).toHaveBeenCalledTimes(2);
      expect(mockQueryWrite.mock.calls[1][1][2]).toBe("tx-2");
    } finally {
      encryption.decrypt = originalDecrypt;
    }
  });
});
