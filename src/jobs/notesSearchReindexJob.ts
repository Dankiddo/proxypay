/**
 * Notes search reindex job.
 *
 * Transaction notes are encrypted application-side and searched through
 * keyed digests (notes_search_tokens / admin_notes_search_tokens) that the
 * database cannot compute. The trg_transactions_flag_stale_notes_search_tokens
 * trigger flags every row whose notes were written without matching tokens;
 * this job recomputes the tokens for those rows so they become searchable.
 *
 * Normal writes go through TransactionModel, which sets tokens inline, so
 * this job is a safety net and usually finds nothing to do.
 */

import { TransactionModel } from "../models/transaction";
import logger from "../utils/logger";

const BATCH_SIZE = parseInt(
  process.env.NOTES_SEARCH_REINDEX_BATCH_SIZE || "500",
  10,
);

/** Upper bound on rows handled per run, so one run cannot hog the database. */
const MAX_ROWS_PER_RUN = parseInt(
  process.env.NOTES_SEARCH_REINDEX_MAX_ROWS || "10000",
  10,
);

export async function runNotesSearchReindexJob(
  model: TransactionModel = new TransactionModel(),
): Promise<{ reindexed: number; failed: number }> {
  let afterId: string | null = null;
  let seen = 0;
  let reindexed = 0;
  let failed = 0;

  while (seen < MAX_ROWS_PER_RUN) {
    const page = await model.reindexStaleNotesSearchTokens(
      Math.min(BATCH_SIZE, MAX_ROWS_PER_RUN - seen),
      afterId,
    );
    if (page.processed === 0) break;
    seen += page.processed;
    reindexed += page.reindexed;
    failed += page.failed;
    afterId = page.lastId;
  }

  if (reindexed > 0 || failed > 0) {
    logger.info({
      type: "notes_search_reindex_complete",
      reindexed,
      failed,
    });
  }
  if (failed > 0) {
    logger.warn({
      type: "notes_search_reindex_undecryptable",
      failed,
      message:
        "Some transactions have notes that could not be decrypted; they remain unsearchable and flagged",
    });
  }

  return { reindexed, failed };
}
