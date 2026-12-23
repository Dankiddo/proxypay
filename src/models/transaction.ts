import { PoolClient } from "pg";
import { queryRead, queryWrite } from "../config/database";
import logger from "../utils/logger";
import { generateReferenceNumber } from "../utils/referenceGenerator";
import { decodeTransactionCursor } from "../utils/transactionCursor";
import { encrypt, decrypt, hashSearchValue } from "../utils/encryption";
import { WebSocketManager } from "../websocket";
import { getRedisPubSub } from "../graphql/redisPubSub";
import { CachedTransactionInvalidation } from "../services/cachedTransactionService";
import { transactionStatusWorkflowService } from "../services/transactionStatusWorkflowService";
import {
  SubscriptionChannels,
  transactionChannel,
  type TransactionUpdatedPayload,
} from "../graphql/subscriptions";
import { z } from "zod";

export type AssetType = "native" | "credit_alphanum4" | "credit_alphanum12";

export enum TransactionStatus {
  Pending = "pending",
  Completed = "completed",
  Failed = "failed",
  Cancelled = "cancelled",
  Review = "review",
  Dispute = "dispute",
  Reversed = "reversed",
  ClawedBack = "clawed_back",
}

export interface Transaction {
  id: string;
  referenceNumber: string;
  type: string;
  amount: string;
  phoneNumber: string;
  provider: string;
  status: TransactionStatus;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
  [key: string]: any;
}

export interface TransactionListFilters {
  minAmount?: number;
  maxAmount?: number;
  provider?: string;
  tags?: string[];
  referenceNumber?: string;
  statuses?: TransactionStatus[];
  // #480 – Advanced filtering
  currency?: string;
  type?: string;
  /** Inclusive range on any filterable temporal field (createdAt/updatedAt/completedAt). */
  dateField?: "createdAt" | "updatedAt";
  startDateTime?: string;
  endDateTime?: string;
  /** Nested AND/OR/NOT filter tree. Takes precedence over the flat fields above. */
  filter?: FilterNode;
}

export interface TransactionCursorOptions {
  before?: string;
  after?: string;
}

export interface WebhookDeliveryUpdate {
  status: "pending" | "delivered" | "failed" | "skipped";
  lastAttemptAt?: Date | null;
  deliveredAt?: Date | null;
  lastError?: string | null;
}

/**
 * Whitelist for #480 range filtering on timestamp columns. `transactions` has
 * no `completed_at`, so completion-time range filtering is not offered rather
 * than failing at execution time.
 */
const DATE_FILTER_COLUMNS: Record<"createdAt" | "updatedAt", string> = {
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const MAX_TAGS = 10;
const TAG_REGEX = /^[a-z0-9-]+$/;
export const MAX_METADATA_BYTES = 10240;

// ── Metadata schema (#645) ────────────────────────────────────────────────────
//
// Transaction metadata must conform to this Zod schema to prevent arbitrary
// JSON structures from breaking reporting and analytics pipelines.
//
// All top-level keys are optional so callers can supply partial metadata.
//
// Unknown keys are intentionally *retained* (`.passthrough()`) for forward
// compatibility: providers and workers may attach extra diagnostic fields
// without requiring a schema change, and metadata written by a newer deploy
// must survive a round-trip through an older one. Only the presence and shape
// of known fields are enforced; the total serialized size is capped separately
// by MAX_METADATA_BYTES in `validateMetadata`.
//
// If you need to add a new first-class metadata field:
//   1. Add the field definition here (keep it optional).
//   2. Update the OpenAPI schema in src/openapi/schemas/transactions.ts.
//   3. Add a test in src/models/__tests__/transaction.metadata.test.ts.

export const metadataSchema = z
  .object({
    /** Short human-readable note attached to the transaction. */
    note: z.string().max(500).optional(),
    /** Merchant-assigned order or invoice identifier. */
    orderId: z.string().max(128).optional(),
    /** Customer-facing reference shown on receipts. */
    customerRef: z.string().max(128).optional(),
    /** ISO 4217 source currency code (e.g. "XAF", "KES"). */
    sourceCurrency: z.string().length(3).optional(),
    /** ISO 4217 destination currency code. */
    destinationCurrency: z.string().length(3).optional(),
    /** Sender display name for Travel Rule / receipt purposes. */
    senderName: z.string().max(256).optional(),
    /** Sender physical address. */
    senderAddress: z.string().max(512).optional(),
    /** Sender date of birth (ISO 8601 date string). */
    senderDob: z.string().optional(),
    /** Sender national ID / passport number. */
    senderIdNumber: z.string().max(64).optional(),
    /** Receiver display name. */
    receiverName: z.string().max(256).optional(),
    /** Receiver physical address. */
    receiverAddress: z.string().max(512).optional(),
    /** Arbitrary merchant-defined tags (max 10 entries, each ≤ 64 chars). */
    tags: z.array(z.string().max(64)).max(10).optional(),
    /**
     * Provider-specific diagnostic data written by the worker.
     * Allowed to carry arbitrary keys so provider integrations can store
     * whatever they need without schema changes.
     */
    stellar: z
      .object({
        transactionHash: z.string().optional(),
        submittedAt: z.string().optional(),
        feeBumps: z.array(z.unknown()).optional(),
      })
      .passthrough()
      .optional(),
    /** Internal reconciliation markers (written by the reconciliation job). */
    reconciliation: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough(); // allow additional keys for forward compatibility

/**
 * Validate and coerce a raw metadata object against {@link metadataSchema}.
 *
 * @throws {Error} with a human-readable Zod error message when the schema
 *   check fails, so the caller can surface a 400 to the client.
 */
export function validateMetadataSchema(
  metadata: unknown,
): Record<string, unknown> {
  const result = metadataSchema.safeParse(metadata);
  if (!result.success) {
    const issues = result.error.issues ?? (result.error as any).errors ?? [];
    const messages = issues
      .map((e) => `${e.path.join(".") || "metadata"}: ${e.message}`)
      .join("; ");
    throw new Error(`Invalid metadata: ${messages}`);
  }
  return result.data as Record<string, unknown>;
}

/**
 * Statuses after which a transaction's idempotency key is released (#619).
 * Restored: the definition was lost in a merge while updateStatus still
 * references it, so every successful status update threw a ReferenceError.
 */
const TERMINAL_IDEMPOTENCY_STATUSES = new Set<TransactionStatus>([
  TransactionStatus.Completed,
  TransactionStatus.Failed,
  TransactionStatus.Cancelled,
  TransactionStatus.Reversed,
  TransactionStatus.ClawedBack,
]);

function phoneSearchTokens(phoneNumber: string): string[] {
  const normalized = phoneNumber.replace(/^\+/, "");
  return Array.from({ length: normalized.length }, (_, index) =>
    hashSearchValue(normalized.slice(index)),
  );
}

/** Words shorter than this are too common to be useful search terms. */
const NOTES_MIN_TOKEN_LENGTH = 2;

/**
 * Split free text into normalized, de-duplicated words (case-insensitive,
 * Unicode-aware). Used both when indexing notes and when parsing a query, so
 * the two always agree.
 */
export function tokenizeNotes(text: string | null | undefined): string[] {
  if (!text) return [];
  const words = text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= NOTES_MIN_TOKEN_LENGTH);
  return Array.from(new Set(words));
}

/**
 * Keyed blind-index digests for searching encrypted notes. The "notes:"
 * prefix domain-separates these from other search tokens (e.g. phone).
 */
export function notesSearchTokens(text: string | null | undefined): string[] {
  return tokenizeNotes(text).map((word) => hashSearchValue(`notes:${word}`));
}

/**
 * Thrown by updateStatus when the transaction's status no longer matches the
 * caller's expected `currentStatus`, i.e. a concurrent update won the race.
 */
export class TransactionStatusConflictError extends Error {
  constructor(
    public readonly transactionId: string,
    public readonly expectedStatus: TransactionStatus,
    public readonly actualStatus: TransactionStatus,
    public readonly requestedStatus: TransactionStatus,
  ) {
    super(
      `Transaction ${transactionId} status changed concurrently: expected ${expectedStatus}, found ${actualStatus} (requested ${requestedStatus})`,
    );
    this.name = "TransactionStatusConflictError";
  }
}

export class InvalidNotesSearchQueryError extends Error {
  constructor() {
    super(
      `Notes search query must contain at least one word of ${NOTES_MIN_TOKEN_LENGTH} or more letters or digits`,
    );
    this.name = "InvalidNotesSearchQueryError";
  }
}

const TRANSACTION_SELECT_COLUMNS = `
  id,
  reference_number AS "referenceNumber",
  provider_reference AS "providerReference",
  type,
  amount::text AS amount,
  fee_amount::text AS "feeAmount",
  phone_number AS "phoneNumber",
  provider,
  stellar_address AS "stellarAddress",
  status,
  COALESCE(tags, '{}') AS tags,
  notes,
  admin_notes AS "adminNotes",
  COALESCE(metadata, '{}') AS metadata,
  location_metadata AS "locationMetadata",
  user_id AS "userId",
  merchant_id AS "merchantId",
  idempotency_key AS "idempotencyKey",
  idempotency_expires_at AS "idempotencyExpiresAt",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

function validateTags(tags: string[]): void {
  if (tags.length > MAX_TAGS)
    throw new Error(`Maximum ${MAX_TAGS} tags allowed`);
  for (const tag of tags) {
    if (!TAG_REGEX.test(tag)) throw new Error(`Invalid tag format: "${tag}"`);
  }
}

export function validateMetadata(metadata: unknown): Record<string, unknown> {
  if (!metadata) return {};
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Metadata must be a JSON object");
  }
  // Issue #645 – validate structure before storing to prevent malformed data
  // from reaching reporting / analytics pipelines.
  const validated = validateMetadataSchema(metadata);
  const json = JSON.stringify(validated);
  if (Buffer.byteLength(json, "utf8") > MAX_METADATA_BYTES) {
    throw new Error(`Metadata exceeds ${MAX_METADATA_BYTES / 1024} KB`);
  }
  return validated;
}

function normalizeEndDate(endDate: string): Date {
  return /^\d{4}-\d{2}-\d{2}$/.test(endDate)
    ? new Date(`${endDate}T23:59:59.999Z`)
    : new Date(endDate);
}

export function mapTransactionRow(row: any): any {
  if (!row) return null;

  return {
    id: String(row.id),
    referenceNumber: row.referenceNumber,
    type: row.type,
    amount: String(row.amount),
    feeAmount: String(row.feeAmount ?? "0"),
    phoneNumber: decrypt(row.phoneNumber),
    provider: row.provider,
    stellarAddress: decrypt(row.stellarAddress),
    status: row.status,
    tags: row.tags ?? [],
    notes: decrypt(row.notes ?? null) ?? undefined,
    adminNotes: decrypt(row.adminNotes ?? null) ?? undefined,
    metadata: row.metadata ?? {},
    locationMetadata: row.locationMetadata ?? null,
    userId: row.userId ?? null,
    assetType: row.assetType ?? "native",
    assetCode: row.assetCode,
    assetIssuer: row.assetIssuer,
    currency: row.currency ?? "USD",
    originalAmount: row.originalAmount ?? row.amount,
    convertedAmount: row.convertedAmount,
    idempotencyKey: row.idempotencyKey,
    idempotencyExpiresAt: row.idempotencyExpiresAt
      ? new Date(row.idempotencyExpiresAt)
      : null,
    createdAt: new Date(row.createdAt),
    updatedAt: row.updatedAt ? new Date(row.updatedAt) : null,
  };
}

export class TransactionModel {
  private buildListWhere(
    startDate?: string,
    endDate?: string,
    filters: TransactionListFilters = {},
  ): { whereSql: string; params: any[] } {
    const conditions: string[] = [];
    const params: any[] = [];

    const addCondition = (condition: string, value: any) => {
      params.push(value);
      conditions.push(condition.replace("?", `$${params.length}`));
    };

    if (startDate) {
      addCondition("created_at >= ?", new Date(`${startDate}T00:00:00.000Z`));
    }

    if (endDate) {
      addCondition("created_at <= ?", normalizeEndDate(endDate));
    }

    if (filters.minAmount !== undefined && Number.isFinite(filters.minAmount)) {
      addCondition("amount >= ?", filters.minAmount);
    }

    if (filters.maxAmount !== undefined && Number.isFinite(filters.maxAmount)) {
      addCondition("amount <= ?", filters.maxAmount);
    }

    if (filters.provider) {
      addCondition("provider = ?", filters.provider);
    }

    if (filters.referenceNumber) {
      addCondition("reference_number = ?", filters.referenceNumber);
    }

    if (filters.statuses?.length) {
      addCondition("status = ANY(?)", filters.statuses);
    }

    if (filters.tags?.length) {
      addCondition("tags @> ?::text[]", filters.tags);
    }

    if (filters.currency) {
      addCondition("currency = ?", filters.currency);
    }

    if (filters.type) {
      addCondition("type = ?", filters.type);
    }

    // #480 – Range filtering on a chosen timestamp column. Validated against
    // the whitelist rather than interpolated, so `dateField` is not a
    // SQL injection vector.
    if (filters.startDateTime || filters.endDateTime) {
      const column = DATE_FILTER_COLUMNS[filters.dateField ?? "createdAt"];
      if (filters.startDateTime) {
        addCondition(`${column} >= ?`, new Date(filters.startDateTime));
      }
      if (filters.endDateTime) {
        addCondition(`${column} <= ?`, new Date(filters.endDateTime));
      }
    }

    // #480 – Advanced filter AST. Compiled last so its placeholders continue
    // the same parameter numbering as the simple conditions above.
    if (filters.filter) {
      const expression =
        typeof filters.filter === "string"
          ? parseFilterExpression(JSON.parse(filters.filter))
          : parseFilterExpression(filters.filter);
      const compiled = compileFilterExpression(expression, params.length + 1);
      params.push(...compiled.params);
      conditions.push(compiled.sql);
    }

    return {
      whereSql: conditions.length ? conditions.join(" AND ") : "TRUE",
      params,
    };
  }

  async create(data: any, client?: PoolClient) {
    validateTags(data.tags ?? []);
    const metadata = validateMetadata(data.metadata);
    const ref = await generateReferenceNumber();

    const insertQuery =
      `INSERT INTO transactions (
        reference_number, provider_reference, type, amount, fee_amount, currency,
        original_amount, converted_amount, phone_number, provider,
        phone_search_tokens, stellar_address, status, tags, notes, user_id,
        idempotency_key, idempotency_expires_at, metadata, location_metadata,
        notes_search_tokens
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21
      ) RETURNING ${TRANSACTION_SELECT_COLUMNS}`;
    const values = [
      ref,
      data.providerReference ?? null,
      data.type,
      data.amount,
      data.fee ?? 0,
      data.currency ?? "USD",
      data.originalAmount ?? data.amount,
      data.convertedAmount ?? null,
      encrypt(data.phoneNumber),
      data.provider,
      phoneSearchTokens(data.phoneNumber),
      encrypt(data.stellarAddress),
      data.status,
      data.tags ?? [],
      encrypt(data.notes ?? null),
      data.userId ?? null,
      data.idempotencyKey ?? null,
      data.idempotencyExpiresAt ?? null,
      JSON.stringify(metadata),
      data.locationMetadata ? JSON.stringify(data.locationMetadata) : null,
      notesSearchTokens(data.notes),
    ];
    const result = client
      ? await client.query(insertQuery, values)
      : await queryWrite(insertQuery, values);

    const transaction = mapTransactionRow(result.rows[0]);

    // Invalidate caches after successful transaction creation.
    if (data.userId) {
      await Promise.resolve(
        CachedTransactionInvalidation.invalidateUserCaches(data.userId),
      ).catch((err) => {
        logger.warn({ err }, "[cache] Failed to invalidate user caches on transaction create");
      });
    }

    if (data.provider) {
      await Promise.resolve(
        CachedTransactionInvalidation.invalidateProviderStats(data.provider),
      ).catch((err) => {
        logger.warn({ err }, "[cache] Failed to invalidate provider stats on transaction create");
      });
    } else {
      await Promise.resolve(
        CachedTransactionInvalidation.invalidateGeneralStats(),
      ).catch((err) => {
        logger.warn({ err }, "[cache] Failed to invalidate general stats on transaction create");
      });
    }

    return transaction;
  }

  async findById(id: string, userId?: string) {
    let q = `SELECT ${TRANSACTION_SELECT_COLUMNS} FROM transactions WHERE id=$1`;
    const params: any[] = [id];

    if (userId) {
      q += ` AND user_id=$2`;
      params.push(userId);
    }

    const res = await queryRead(q, params);
    return mapTransactionRow(res.rows[0]);
  }

  /**
   * Set a transaction's status.
   *
   * Optimistic concurrency control (compare-and-set in a single statement):
   * the UPDATE only applies if the row still has the expected status (and,
   * when supplied, the expected version). If another worker changed the row
   * first, a TransactionStatusConflictError is thrown instead of silently
   * overwriting its result (last-writer-wins).
   *
   * When `currentStatus` is omitted, the row's current status is read first
   * and used as the expected status, so concurrent writers can never race
   * into an inconsistent final state even without a distributed lock.
   */
  async updateStatus(
    id: string,
    status: TransactionStatus,
    userId?: string,
    currentStatus?: TransactionStatus,
    expectedVersion?: number,
  ) {
    let expectedStatus = currentStatus;

    if (expectedStatus) {
      transactionStatusWorkflowService.validateBaseTransition(
        id,
        expectedStatus,
        status,
      );
    } else {
      // No explicit expectation: snapshot the current status so the UPDATE
      // below is still a compare-and-set and cannot clobber a concurrent
      // transition.
      let snapshotQ = `SELECT status FROM transactions WHERE id=$1`;
      const snapshotParams: any[] = [id];
      if (userId) {
        snapshotQ += ` AND user_id=$2`;
        snapshotParams.push(userId);
      }
      const snapshot = await queryWrite(snapshotQ, snapshotParams);
      if (!snapshot.rowCount) {
        return;
      }
      expectedStatus = snapshot.rows[0].status as TransactionStatus;
      transactionStatusWorkflowService.validateBaseTransition(
        id,
        expectedStatus,
        status,
      );
    }

    let q = `UPDATE transactions SET status=$1, updated_at=NOW() WHERE id=$2`;
    const params: any[] = [status, id];

    if (userId) {
      params.push(userId);
      q += ` AND user_id=$${params.length}`;
    }

    params.push(expectedStatus);
    q += ` AND status=$${params.length}`;

    if (expectedVersion !== undefined) {
      params.push(expectedVersion);
      q += ` AND version=$${params.length}`;
    }

    q += ` RETURNING user_id, provider, reference_number, updated_at`;

    const res = await queryWrite(q, params);
    if (!res.rowCount) {
      // Distinguish "not found" from "status changed underneath us". Read
      // from the primary so replica lag can't hide the concurrent write.
      let existsQ = `SELECT status FROM transactions WHERE id=$1`;
      const existsParams: any[] = [id];
      if (userId) {
        existsQ += ` AND user_id=$2`;
        existsParams.push(userId);
      }
      const existing = await queryWrite(existsQ, existsParams);
      if (existing.rowCount) {
        throw new TransactionStatusConflictError(
          id,
          expectedStatus,
          existing.rows[0].status,
          status,
        );
      }
      return;
    }

    const row = res.rows[0];

    // ── Invalidate caches on transaction status update ────────────────────
    if (row.user_id) {
      await Promise.resolve(
        CachedTransactionInvalidation.invalidateUserCaches(row.user_id),
      ).catch((err) => {
        logger.warn({ err }, "[cache] Failed to invalidate user caches on transaction status update");
      });
    }

    if (row.provider) {
      await Promise.resolve(
        CachedTransactionInvalidation.invalidateProviderStats(row.provider),
      ).catch((err) => {
        logger.warn({ err }, "[cache] Failed to invalidate provider stats on transaction update");
      });
    } else {
      await Promise.resolve(
        CachedTransactionInvalidation.invalidateGeneralStats(),
      ).catch((err) => {
        logger.warn({ err }, "[cache] Failed to invalidate general stats on transaction update");
      });
    }

    // ── Release the idempotency key on terminal states ────────────────────
    // A transaction that timed out and was later recovered must not keep its
    // key around, otherwise the stale key blocks legitimate retries (#619).
    if (TERMINAL_IDEMPOTENCY_STATUSES.has(status)) {
      await this.releaseIdempotencyKey(id).catch((err) => {
        logger.warn({ err }, `[idempotency] Failed to release key for transaction ${id}`);
      });
    }

    // ── Publish GraphQL subscription event ──────────────────────────────
    // Publish to both the per-transaction channel (targeted) and the
    // broadcast channel (for clients watching all transactions).
    const pubsub = getRedisPubSub();

    const payload: TransactionUpdatedPayload = {
      id,
      referenceNumber: row.reference_number,
      status,
      updatedAt: new Date(row.updated_at).toISOString(),
    };

    await pubsub.publish(transactionChannel(id), payload);
    await pubsub.publish(SubscriptionChannels.TRANSACTION_UPDATED, payload);

    const ws = WebSocketManager.getInstance();
    await ws?.broadcastTransactionUpdate({
      id,
      status,
      type: row.type,
      userId: row.user_id,
    });
  }

  /**
   * Full-word, case-insensitive search over notes and admin notes.
   *
   * Notes are encrypted at rest, so the database cannot tokenize them. Each
   * row instead carries keyed digests of its words (see notesSearchTokens);
   * a row matches when its notes, or its admin notes, contain every word of
   * the query. Results are newest first.
   *
   * @throws InvalidNotesSearchQueryError when the query has no searchable words
   */
  async searchByNotes(query: string) {
    const tokens = notesSearchTokens(query);
    if (tokens.length === 0) {
      throw new InvalidNotesSearchQueryError();
    }

    const res = await queryRead(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}
       FROM transactions
       WHERE notes_search_tokens @> $1::text[]
          OR admin_notes_search_tokens @> $1::text[]
       ORDER BY created_at DESC, id DESC`,
      [tokens],
    );

    return res.rows.map(mapTransactionRow);
  }

  /**
   * Populate notes search tokens for rows written before the
   * notes_search_tokens columns existed. Processes one keyset page per call;
   * returns the last processed id (pass it back as `afterId`) or null when done.
   */
  async backfillNotesSearchTokens(
    batchSize = 500,
    afterId: string | null = null,
  ): Promise<{ processed: number; lastId: string | null }> {
    const res = await queryWrite(
      `SELECT id, notes, admin_notes
       FROM transactions
       WHERE ($1::uuid IS NULL OR id > $1::uuid)
         AND (notes IS NOT NULL OR admin_notes IS NOT NULL)
       ORDER BY id
       LIMIT $2`,
      [afterId, batchSize],
    );

    for (const row of res.rows) {
      await queryWrite(
        `UPDATE transactions
         SET notes_search_tokens = $1, admin_notes_search_tokens = $2
         WHERE id = $3`,
        [
          notesSearchTokens(decrypt(row.notes ?? null)),
          notesSearchTokens(decrypt(row.admin_notes ?? null)),
          row.id,
        ],
      );
    }

    return {
      processed: res.rows.length,
      lastId: res.rows.length ? res.rows[res.rows.length - 1].id : null,
    };
  }

  /**
   * Recompute notes search tokens for rows the
   * trg_transactions_flag_stale_notes_search_tokens trigger flagged: rows
   * whose notes were written without their tokens. Processes one keyset page
   * per call; pass the returned lastId back as `afterId`, and stop when
   * `processed` is 0.
   *
   * Each UPDATE only applies if the row's notes still match what was read, so
   * a concurrent edit is never overwritten with tokens for older notes; such a
   * row stays flagged (or was re-indexed by its writer) and is retried later.
   * A row whose notes cannot be decrypted is skipped and left flagged.
   */
  async reindexStaleNotesSearchTokens(
    batchSize = 500,
    afterId: string | null = null,
  ): Promise<{
    processed: number;
    reindexed: number;
    failed: number;
    lastId: string | null;
  }> {
    const res = await queryWrite(
      `SELECT id, notes, admin_notes
       FROM transactions
       WHERE notes_search_tokens_stale
         AND ($1::uuid IS NULL OR id > $1::uuid)
       ORDER BY id
       LIMIT $2`,
      [afterId, batchSize],
    );

    let reindexed = 0;
    let failed = 0;
    for (const row of res.rows) {
      let tokens: string[];
      let adminTokens: string[];
      try {
        tokens = notesSearchTokens(decrypt(row.notes ?? null));
        adminTokens = notesSearchTokens(decrypt(row.admin_notes ?? null));
      } catch {
        failed++;
        continue;
      }

      const update = await queryWrite(
        `UPDATE transactions
         SET notes_search_tokens = $1,
             admin_notes_search_tokens = $2,
             notes_search_tokens_stale = false
         WHERE id = $3
           AND notes IS NOT DISTINCT FROM $4
           AND admin_notes IS NOT DISTINCT FROM $5`,
        [tokens, adminTokens, row.id, row.notes, row.admin_notes],
      );
      reindexed += update.rowCount ?? 0;
    }

    return {
      processed: res.rows.length,
      reindexed,
      failed,
      lastId: res.rows.length ? res.rows[res.rows.length - 1].id : null,
    };
  }

  async getBalanceStatistics(userId: string) {
    const res = await queryRead(
      `SELECT 
        COALESCE(SUM(t.amount) FILTER (WHERE t.type='deposit' AND t.status='completed'),0)::text as total_deposited,
        COALESCE(SUM(t.amount) FILTER (WHERE t.type='withdraw' AND t.status IN ('completed', 'pending')),0)::text as total_withdrawn,
        (COALESCE(SUM(t.amount) FILTER (WHERE t.type='deposit' AND t.status='completed'),0) -
         COALESCE(SUM(t.amount) FILTER (WHERE t.type='withdraw' AND t.status IN ('completed', 'pending')),0))::text as current_balance,
        (COALESCE(SUM(t.amount) FILTER (WHERE t.type='deposit' AND t.status='completed' AND t.created_at + (u.settlement_delay_days || ' days')::interval <= CURRENT_TIMESTAMP),0) -
         COALESCE(SUM(t.amount) FILTER (WHERE t.type='withdraw' AND t.status IN ('completed', 'pending')),0))::text as available_balance,
        COALESCE(SUM(t.amount) FILTER (WHERE t.type='deposit' AND t.status='completed' AND t.created_at + (u.settlement_delay_days || ' days')::interval > CURRENT_TIMESTAMP),0)::text as pending_balance
       FROM transactions t
       JOIN users u ON t.user_id = u.id
       WHERE t.user_id=$1`,
      [userId]
    );

    return res.rows[0];
  }

  async findCompletedByUserSince(
    userId: string,
    since: Date,
  ): Promise<Transaction[]> {
    const query = `
      SELECT ${TRANSACTION_SELECT_COLUMNS}
      FROM transactions
      WHERE user_id = $1
        AND status = 'completed'
        AND created_at >= $2
      ORDER BY created_at DESC
    `;

    const result = await queryRead(query, [userId, since]);
    return result.rows.map(mapTransactionRow);
  }

  async list(
    limit = 50,
    offset = 0,
    startDate?: string,
    endDate?: string,
    filters: TransactionListFilters = {},
    cursorOptions: TransactionCursorOptions = {},
  ): Promise<Transaction[]> {
    const cappedLimit = Math.min(Math.max(limit, 1), 1000);
    const safeOffset = Math.max(offset, 0);
    const { before, after } = cursorOptions;

    if (before && after) {
      throw new Error("Use either before or after cursor, not both");
    }

    const { whereSql, params } = this.buildListWhere(
      startDate,
      endDate,
      filters,
    );

    if (after || before) {
      const cursor = decodeTransactionCursor((after || before) as string);
      const comparator = after ? "<" : ">";
      const direction = after ? "DESC" : "ASC";
      const cursorCreatedAtParam = params.length + 1;
      const cursorIdParam = params.length + 2;
      const limitParam = params.length + 3;

      const result = await queryRead(
        `SELECT ${TRANSACTION_SELECT_COLUMNS}
         FROM transactions
         WHERE ${whereSql}
           AND (created_at, id) ${comparator} ($${cursorCreatedAtParam}, $${cursorIdParam})
         ORDER BY created_at ${direction}, id ${direction}
         LIMIT $${limitParam}`,
        [...params, cursor.createdAt, cursor.id, cappedLimit],
      );

      return result.rows.map(mapTransactionRow);
    }

    if (safeOffset > 0) {
      const anchorOffsetParam = params.length + 1;
      const limitParam = params.length + 2;

      const result = await queryRead(
        `WITH anchor AS (
           SELECT created_at, id
           FROM transactions
           WHERE ${whereSql}
           ORDER BY created_at DESC, id DESC
           LIMIT 1 OFFSET $${anchorOffsetParam}
         )
         SELECT ${TRANSACTION_SELECT_COLUMNS}
         FROM transactions
         WHERE ${whereSql}
           AND EXISTS (SELECT 1 FROM anchor)
           AND (created_at, id) < (SELECT created_at, id FROM anchor)
         ORDER BY created_at DESC, id DESC
         LIMIT $${limitParam}`,
        [...params, safeOffset - 1, cappedLimit],
      );

      return result.rows.map(mapTransactionRow);
    }

    const limitParam = params.length + 1;
    const result = await queryRead(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}
       FROM transactions
       WHERE ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT $${limitParam}`,
      [...params, cappedLimit],
    );

    return result.rows.map(mapTransactionRow);
  }

  async count(
    startDate?: string,
    endDate?: string,
    filters: TransactionListFilters = {},
  ): Promise<number> {
    const { whereSql, params } = this.buildListWhere(
      startDate,
      endDate,
      filters,
    );

    const result = await queryRead(
      `SELECT COUNT(*)::int AS total
       FROM transactions
       WHERE ${whereSql}`,
      params,
    );

    return Number(result.rows[0]?.total ?? 0);
  }

  async findByStatuses(
    statuses: TransactionStatus[] = [],
    limit = 50,
    offset = 0,
  ): Promise<Transaction[]> {
    return this.list(limit, offset, undefined, undefined, { statuses });
  }

  async countByStatuses(statuses: TransactionStatus[] = []): Promise<number> {
    return this.count(undefined, undefined, { statuses });
  }

  async findByUserId(userId: string): Promise<Transaction[]> {
    const result = await queryRead(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}
       FROM transactions
       WHERE user_id = $1`,
      [userId],
    );

    return result.rows.map(mapTransactionRow).filter((t: any) => t !== null);
  }

  async findByReferenceNumber(
    referenceNumber: string,
  ): Promise<Transaction | null> {
    const result = await queryRead(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}
       FROM transactions
       WHERE reference_number = $1`,
      [referenceNumber],
    );

    return mapTransactionRow(result.rows[0]);
  }

  async findByTags(tags: string[]): Promise<Transaction[]> {
    validateTags(tags);

    const result = await queryRead(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}
       FROM transactions
       WHERE tags @> $1
       ORDER BY created_at DESC`,
      [tags],
    );

    return result.rows.map(mapTransactionRow).filter((t: any) => t !== null);
  }

  async addTags(id: string, tags: string[]): Promise<Transaction | null> {
    validateTags(tags);

    const result = await queryWrite(
      `UPDATE transactions
       SET tags = (
         SELECT ARRAY(SELECT DISTINCT unnest(tags || $1::TEXT[]))
         FROM transactions
         WHERE id = $2
       ),
       updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
         AND cardinality(
           ARRAY(SELECT DISTINCT unnest(tags || $1::TEXT[]))
         ) <= ${MAX_TAGS}
       RETURNING ${TRANSACTION_SELECT_COLUMNS}`,
      [tags, id],
    );

    return mapTransactionRow(result.rows[0]);
  }

  async removeTags(id: string, tags: string[]): Promise<Transaction | null> {
    const result = await queryWrite(
      `UPDATE transactions
       SET tags = ARRAY(
         SELECT unnest(tags)
         EXCEPT
         SELECT unnest($1::TEXT[])
       ),
       updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING ${TRANSACTION_SELECT_COLUMNS}`,
      [tags, id],
    );

    return mapTransactionRow(result.rows[0]);
  }

  async incrementRetryCount(id: string): Promise<number> {
    const result = await queryWrite<{ retry_count: number }>(
      `UPDATE transactions
       SET retry_count = COALESCE(retry_count, 0) + 1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING retry_count`,
      [id],
    );

    return result.rows[0]?.retry_count ?? 0;
  }

  async updateNotes(id: string, notes: string): Promise<Transaction | null> {
    if (notes.length > 1000) {
      throw new Error("Notes cannot exceed 1000 characters");
    }

    const encryptedNotes = encrypt(notes);
    const result = await queryWrite(
      `UPDATE transactions
       SET notes = $1, notes_search_tokens = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3
       RETURNING ${TRANSACTION_SELECT_COLUMNS}`,
      [encryptedNotes, notesSearchTokens(notes), id],
    );

    return mapTransactionRow(result.rows[0]);
  }

  async updateAdminNotes(
    id: string,
    adminNotes: string,
  ): Promise<Transaction | null> {
    if (adminNotes.length > 1000) {
      throw new Error("Admin notes cannot exceed 1000 characters");
    }

    const encryptedAdminNotes = encrypt(adminNotes);
    const result = await queryWrite(
      `UPDATE transactions
       SET admin_notes = $1, admin_notes_search_tokens = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3
       RETURNING ${TRANSACTION_SELECT_COLUMNS}`,
      [encryptedAdminNotes, notesSearchTokens(adminNotes), id],
    );

    return mapTransactionRow(result.rows[0]);
  }

  async updateMetadata(
    id: string,
    metadata: Record<string, unknown>,
  ): Promise<Transaction | null> {
    const validated = validateMetadata(metadata);

    const result = await queryWrite(
      `UPDATE transactions
       SET metadata = $1::jsonb, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING ${TRANSACTION_SELECT_COLUMNS}`,
      [JSON.stringify(validated), id],
    );

    return mapTransactionRow(result.rows[0]);
  }

  async patchMetadata(
    id: string,
    patch: Record<string, unknown>,
  ): Promise<Transaction | null> {
    validateMetadata(patch);

    const result = await queryWrite(
      `UPDATE transactions
       SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING ${TRANSACTION_SELECT_COLUMNS}`,
      [JSON.stringify(patch), id],
    );

    const row = mapTransactionRow(result.rows[0]);
    if (row) {
      const combinedSize = Buffer.byteLength(
        JSON.stringify(row.metadata),
        "utf8",
      );
      if (combinedSize > MAX_METADATA_BYTES) {
        const keys = Object.keys(patch);
        await queryWrite(
          `UPDATE transactions
           SET metadata = metadata - $1::text[],
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [keys, id],
        );
        throw new Error(
          `Metadata exceeds maximum size of ${MAX_METADATA_BYTES / 1024} KB`,
        );
      }
    }

    return row;
  }

  async removeMetadataKeys(
    id: string,
    keys: string[],
  ): Promise<Transaction | null> {
    if (!keys.length) return this.findById(id);

    const result = await queryWrite(
      `UPDATE transactions
       SET metadata = metadata - $1::text[],
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING ${TRANSACTION_SELECT_COLUMNS}`,
      [keys, id],
    );

    return mapTransactionRow(result.rows[0]);
  }

  async findByMetadata(
    filter: Record<string, unknown>,
  ): Promise<Transaction[]> {
    const result = await queryRead(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}
       FROM transactions
       WHERE metadata @> $1::jsonb
       ORDER BY created_at DESC`,
      [JSON.stringify(filter)],
    );

    return result.rows.map(mapTransactionRow).filter((t: any) => t !== null);
  }

  /**
   * Search transactions by phone number.
   *
   * @param phoneNumber          Phone number the client searched for.
   * @param limit                Page size (clamped to 1..100).
   * @param offset               Row offset.
   * @param merchantIds          Optional merchant filter — matches any of the
   *                             supplied merchant ids (issue #621).
   */
  async searchByPhoneNumber(
    phoneNumber: string,
    limit = 50,
    offset = 0,
    merchantIds: string[] = [],
  ): Promise<{ transactions: Transaction[]; total: number }> {
    const capped = Math.min(Math.max(limit, 1), 100);
    const off = Math.max(offset, 0);

    const normalized = phoneNumber.replace(/^\+/, "");
    const params: unknown[] = [hashSearchValue(normalized)];

    let merchantClause = "";
    if (merchantIds.length > 0) {
      params.push(merchantIds);
      merchantClause = `AND merchant_id = ANY($${params.length}::uuid[])`;
    }

    params.push(capped, off);
    const limitParam = params.length - 1;
    const offsetParam = params.length;

    const result = await queryRead(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}, COUNT(*) OVER()::int AS "total"
        FROM transactions
        WHERE phone_search_tokens @> ARRAY[$1]::text[]
          ${merchantClause}
        ORDER BY created_at DESC, id DESC
        LIMIT $${limitParam} OFFSET $${offsetParam}`,
      params,
    );

    const mapped = result.rows
      .map((r: any) => mapTransactionRow(r))
      .filter((t: any): t is Transaction => t !== null);

    const total = Number(result.rows[0]?.total ?? 0);

    return { transactions: mapped, total };
  }

  async releaseAllExpiredIdempotencyKeys(): Promise<number> {
    const result = await queryWrite<{ released: number }>(
      `WITH updated AS (
          UPDATE transactions
          SET idempotency_key = NULL,
              idempotency_expires_at = NULL,
              updated_at = CURRENT_TIMESTAMP
          WHERE idempotency_key IS NOT NULL
            AND idempotency_expires_at IS NOT NULL
            AND idempotency_expires_at <= CURRENT_TIMESTAMP
          RETURNING 1
        )
        SELECT COUNT(*)::int AS released FROM updated`,
    );

    return result?.rows?.[0]?.released || 0;
  }

  /**
   * Release the idempotency key held by a transaction, e.g. once it reaches a
   * terminal state. Returns `true` when a key was actually cleared.
   */
  async releaseIdempotencyKey(transactionId: string): Promise<boolean> {
    const result = await queryWrite(
      `UPDATE transactions
       SET idempotency_key = NULL,
           idempotency_expires_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
         AND idempotency_key IS NOT NULL`,
      [transactionId],
    );

    return (result?.rowCount ?? 0) > 0;
  }

  async releaseExpiredIdempotencyKey(idempotencyKey: string): Promise<void> {
    await queryWrite(
      `UPDATE transactions
       SET idempotency_key = NULL,
           idempotency_expires_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE idempotency_key = $1
         AND idempotency_expires_at IS NOT NULL
         AND idempotency_expires_at <= CURRENT_TIMESTAMP`,
      [idempotencyKey],
    );
  }

  async findActiveByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<Transaction | null> {
    const result = await queryRead(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}
       FROM transactions
       WHERE idempotency_key = $1
         AND (
           idempotency_expires_at IS NULL
           OR idempotency_expires_at > CURRENT_TIMESTAMP
         )
       ORDER BY created_at DESC
       LIMIT 1`,
      [idempotencyKey],
    );

    return mapTransactionRow(result.rows[0]);
  }

  async findByStatusAndProvider(
    status: TransactionStatus,
    provider: string,
    type: "deposit" | "withdraw",
    limit = 50,
  ): Promise<Transaction[]> {
    const capped = Math.min(Math.max(limit, 1), 50);

    const result = await queryRead(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}
        FROM transactions
        WHERE status = $1
          AND provider = $2
          AND type = $3
        ORDER BY created_at ASC
        LIMIT $4`,
      [status, provider.toLowerCase(), type, capped],
    );

    return result.rows.map(mapTransactionRow).filter((t: any) => t !== null);
  }

  async updateWebhookDelivery(
    id: string,
    delivery: WebhookDeliveryUpdate,
  ): Promise<void> {
    await queryWrite(
      `UPDATE transactions
       SET webhook_delivery_status = $1,
           webhook_last_attempt_at = $2,
           webhook_delivered_at = $3,
           webhook_last_error = $4,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $5`,
      [
        delivery.status,
        delivery.lastAttemptAt ?? null,
        delivery.deliveredAt ?? null,
        delivery.lastError ?? null,
        id,
      ],
    );
  }

  /**
   * Store the provider-issued confirmation reference on a transaction.
   *
   * Issue #643 – after a withdrawal the mobile-money provider returns a
   * reference (e.g. MTN `financialTransactionId`).  Persisting it in
   * `provider_reference` enables bidirectional reconciliation: we can look up
   * a ProxyPay transaction by the provider's own reference and vice-versa.
   *
   * @param id              Internal ProxyPay transaction ID
   * @param providerReference  Provider-issued confirmation / transaction ID
   */
  async updateProviderReference(
    id: string,
    providerReference: string,
  ): Promise<Transaction | null> {
    const result = await queryWrite(
      `UPDATE transactions
       SET provider_reference = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING ${TRANSACTION_SELECT_COLUMNS}`,
      [providerReference, id],
    );

    return mapTransactionRow(result.rows[0]);
  }

  /**
   * Look up a transaction by the provider-issued reference.
   *
   * Enables reconciliation workflows to map a provider confirmation back to
   * the corresponding internal ProxyPay transaction.
   *
   * @param providerReference  Provider-issued confirmation / transaction ID
   */
  async findByProviderReference(
    providerReference: string,
  ): Promise<Transaction | null> {
    const result = await queryRead(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}
       FROM transactions
       WHERE provider_reference = $1
       LIMIT 1`,
      [providerReference],
    );

    return mapTransactionRow(result.rows[0]);
  }
}
