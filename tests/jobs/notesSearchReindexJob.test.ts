jest.mock("../../src/models/transaction", () => ({
  TransactionModel: jest.fn(),
}));
jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { runNotesSearchReindexJob } from "../../src/jobs/notesSearchReindexJob";

describe("runNotesSearchReindexJob", () => {
  it("pages through flagged rows until none remain", async () => {
    const reindex = jest
      .fn()
      .mockResolvedValueOnce({ processed: 2, reindexed: 2, failed: 0, lastId: "b" })
      .mockResolvedValueOnce({ processed: 1, reindexed: 0, failed: 1, lastId: "c" })
      .mockResolvedValueOnce({ processed: 0, reindexed: 0, failed: 0, lastId: null });

    const result = await runNotesSearchReindexJob({
      reindexStaleNotesSearchTokens: reindex,
    } as any);

    expect(result).toEqual({ reindexed: 2, failed: 1 });
    expect(reindex).toHaveBeenCalledTimes(3);
    expect(reindex.mock.calls[0][1]).toBeNull();
    expect(reindex.mock.calls[1][1]).toBe("b");
    expect(reindex.mock.calls[2][1]).toBe("c");
  });

  it("does nothing when no rows are flagged", async () => {
    const reindex = jest
      .fn()
      .mockResolvedValue({ processed: 0, reindexed: 0, failed: 0, lastId: null });

    await expect(
      runNotesSearchReindexJob({ reindexStaleNotesSearchTokens: reindex } as any),
    ).resolves.toEqual({ reindexed: 0, failed: 0 });
    expect(reindex).toHaveBeenCalledTimes(1);
  });
});
