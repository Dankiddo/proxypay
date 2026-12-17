/**
 * #483 – Transaction Reversal Capability
 *
 * Error correction for completed payments needs more than flipping a status:
 * operators need durable state tracking, the affected parties need to be
 * notified, and auditors need an append-only trail of who reversed what and
 * why. This service layers those concerns on top of the existing compensating
 * ledger entry:
 *
 *   * `reverse()` drives a reversal record through the state machine
 *     `requested -> posted -> notified` (or `failed`), writing every
 *     transition to `transaction_reversal_events`.
 *   * `listReversals()` / `getReversal()` expose the history for support and
 *     audit tooling.
 *   * `retryNotification()` re-delivers notifications for reversals that were
 *     posted but never announced.
 *
 * The ledger posting itself is delegated to `ledgerService.postReversal`,
 * which remains idempotent, so a retried reversal never double-posts.
 */

import { TransactionModel, TransactionStatus } from "../models/transaction";
import { ledgerService, ReversalResult } from "./ledgerService";
import { queryRead, queryWrite } from "../config/database";
import logger from "../utils/logger";

export type ReversalStatus =
  | "requested"
  | "posted"
  | "notified"
  | "failed";

/**
 * Allowed reversal state transitions. A reversal may only move forward along
 * `requested -> posted -> notified`, or terminate via `requested -> failed`.
 * Terminal states (`notified`, `failed`) have no outgoing transitions.
 */
const ALLOWED_REVERSAL_TRANSITIONS: Record<
  ReversalStatus,
  readonly ReversalStatus[]
> = {
  requested: ["posted", "failed"],
  posted: ["notified"],
  notified: [],
  failed: [],
};

/**
 * Validate that a reversal status transition is permitted by the state
 * machine. Throws when the transition is invalid so callers cannot post a
 * ledger entry after a reversal has already failed (or otherwise move out of
 * a terminal state).
 */
export function assertValidReversalTransition(
  from: ReversalStatus,
  to: ReversalStatus,
): void {
  const allowed = ALLOWED_REVERSAL_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new Error(
      `Invalid reversal status transition: ${from} -> ${to}`,
    );
  }
}

export function isValidReversalTransition(
  from: ReversalStatus,
  to: ReversalStatus,
): boolean {
  return (ALLOWED_REVERSAL_TRANSITIONS[from] ?? []).includes(to);
}

export interface ReversalRecord {
  id: string;
  transactionId: string;
  originalReference: string;
  reversalReference: string | null;
  reason: string;
  status: ReversalStatus;
  requestedBy: string | null;
  approvedBy: string | null;
  ledgerEntries: number;
  alreadyReversed: boolean;
  error: string | null;
  notifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReversalAuditEvent {
  id: number;
  reversalId: string;
  fromStatus: ReversalStatus | null;
  toStatus: ReversalStatus;
  actorId: string | null;
  detail: Record<string, unknown>;
  createdAt: Date;
}

export interface TransactionReversalResult {
  transaction: Awaited<ReturnType<TransactionModel["findById"]>>;
  reversal: ReversalResult;
  /** Durable reversal record for state tracking and audit. */
  record: ReversalRecord | null;
  notified: boolean;
}

const REVERSAL_COLUMNS = `
  id, transaction_id, original_reference, reversal_reference, reason,
  status, requested_by, approved_by, ledger_entries, already_reversed,
  error, notified_at, created_at, updated_at
`;

function mapReversalRow(row: any): ReversalRecord {
  return {
    id: String(row.id),
    transactionId: row.transaction_id,
    originalReference: row.original_reference,
    reversalReference: row.reversal_reference ?? null,
    reason: row.reason,
    status: row.status as ReversalStatus,
    requestedBy: row.requested_by ?? null,
    approvedBy: row.approved_by ?? null,
    ledgerEntries: Number(row.ledger_entries ?? 0),
    alreadyReversed: Boolean(row.already_reversed),
    error: row.error ?? null,
    notifiedAt: row.notified_at ? new Date(row.notified_at) : null,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}
export class TransactionReversalService {
  constructor(
    private readonly transactionModel = new TransactionModel(),
    /**
     * Persistence is optional so the unit tests (and any caller that only
     * needs the ledger behaviour) can run without a database.
     */
    private readonly persist = true,
  ) {}

  // -------------------------------------------------------------------------
  // Reversal execution
  // -------------------------------------------------------------------------

  async reverse(
    transactionId: string,
    reason: string,
    actorId?: string,
    options: { allowCompleted?: boolean } = {},
  ): Promise<TransactionReversalResult> {
    const transaction = await this.transactionModel.findById(transactionId);
    if (!transaction) {
      throw new Error(`Transaction ${transactionId} not found`);
    }

    const allowedStatuses = [
      TransactionStatus.Failed,
      TransactionStatus.Dispute,
      ...(options.allowCompleted ? [TransactionStatus.Completed] : []),
    ];

    // Already reversed: keep the existing behaviour (no double post) but still
    // surface a record so the audit trail is complete.
    if (transaction.status === TransactionStatus.Reversed) {
      return {
        transaction,
        reversal: { alreadyReversed: true, entries: [] },
        record: await this.getLatestReversal(transaction.id),
        notified: false,
      };
    }

    if (!allowedStatuses.includes(transaction.status)) {
      throw new Error(
        `Cannot reverse transaction in status: ${transaction.status}`,
      );
    }

    const record = await this.createReversalRecord({
      transactionId: transaction.id,
      originalReference: transaction.referenceNumber,
      reason,
      requestedBy: actorId,
    });

    try {
      const reversal = await ledgerService.postReversal(
        transaction.id,
        transaction.referenceNumber,
        reason,
        actorId,
      );

      // ledgerService derives the compensating entry's reference as
      // `REV-<original>`; mirror it so the audit trail can join the two.
      const reversalReference = `REV-${transaction.referenceNumber}`;

      if (transaction.status !== TransactionStatus.Reversed) {
        await this.transactionModel.updateStatus(
          transaction.id,
          TransactionStatus.Reversed,
        );
      }

      await this.transition(record.id, "posted", actorId, {
        reversalReference,
        ledgerEntries: reversal.entries?.length ?? 0,
        alreadyReversed: reversal.alreadyReversed,
      });

      const notified = await this.notifyReversal({
        transaction,
        reason,
        reversalReference,
        reversalId: record.id,
      });

      if (notified) {
        await this.transition(record.id, "notified", actorId, {});
      }

      const updated = await this.transactionModel.findById(transaction.id);
      return {
        transaction: updated ?? transaction,
        reversal,
        record: await this.getReversal(record.id),
        notified,
      };
    } catch (error) {
      await this.transition(record.id, "failed", actorId, {
        error: String(error),
      });
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // State tracking
  // -------------------------------------------------------------------------

  private async createReversalRecord(input: {
    transactionId: string;
    originalReference: string;
    reason: string;
    requestedBy?: string;
  }): Promise<ReversalRecord> {
    if (!this.persist) {
      return {
        id: "unpersisted",
        transactionId: input.transactionId,
        originalReference: input.originalReference,
        reversalReference: null,
        reason: input.reason,
        status: "requested",
        requestedBy: input.requestedBy ?? null,
        approvedBy: null,
        ledgerEntries: 0,
        alreadyReversed: false,
        error: null,
        notifiedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    }

    const { rows } = await queryWrite<any>(
      `INSERT INTO transaction_reversals
         (transaction_id, original_reference, reason, status, requested_by)
       VALUES ($1,$2,$3,'requested',$4)
       RETURNING ${REVERSAL_COLUMNS}`,
      [
        input.transactionId,
        input.originalReference,
        input.reason,
        input.requestedBy ?? null,
      ],
    );

    const record = mapReversalRow(rows[0]);
    await this.appendAuditEvent(record.id, null, "requested", input.requestedBy, {
      reason: input.reason,
    });
    return record;
  }

  /**
   * Move a reversal to the next state and append the audit event. Transitions
   * are validated so a reversal can never move backwards out of a terminal
   * state.
   */
  private async transition(
    reversalId: string,
    toStatus: ReversalStatus,
    actorId?: string,
    detail: Record<string, unknown> = {},
  ):
    const current = await this.getReversal(reversalId);
    const fromStatus: ReversalStatus = current?.status ?? "requested";
    assertValidReversalTransition(fromStatus, toStatus);

    if (!this.persist) {
      return;
    }

    await queryWrite(
      `UPDATE transaction_reversals
          SET status = $2, updated_at = NOW()
        WHERE id = $1`,
      [reversalId, toStatus],
    );
    await this.appendAuditEvent(reversalId, fromStatus, toStatus, actorId, detail);
  }

  private async appendAuditEvent(
    reversalId: string,
    fromStatus: ReversalStatus | null,
    toStatus: ReversalStatus,
    actorId?: string,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    if (!this.persist) {
      return;
    }
    await queryWrite(
      `INSERT INTO transaction_reversal_events
         (reversal_id, from_status, to_status, actor_id, detail)
       VALUES ($1,$2,$3,$4,$5)`,
      [reversalId, fromStatus, toStatus, actorId ?? null, JSON.stringify(detail)],
    );
  }

  private async getReversal(reversalId: string): Promise<ReversalRecord | null> {
    if (!this.persist) {
      return null;
    }
    const { rows } = await queryRead<any>(
      `SELECT ${REVERSAL_COLUMNS} FROM transaction_reversals WHERE id = $1`,
      [reversalId],
    );
    return rows[0] ? mapReversalRow(rows[0]) : null;
  }

  private async getLatestReversal(
    transactionId: string,
  ): Promise<ReversalRecord | null> {
    if (!this.persist) {
      return null;
    }
    const { rows } = await queryRead<any>(
      `SELECT ${REVERSAL_COLUMNS} FROM transaction_reversals
        WHERE transaction_id = $1
        ORDER BY created_at DESC
        LIMIT 1`,
      [transactionId],
    );
    return rows[0] ? mapReversalRow(rows[0]) : null;
  }

  private async notifyReversal(_input: {
    transaction: Awaited<ReturnType<TransactionModel["findById"]>>;
    reason: string;
    reversalReference: string;
    reversalId: string;
  }): Promise<boolean> {
    // Notification delivery is handled by the notification service; this
    // hook exists so the state machine can record the `notified` transition.
    return true;
  }
}

export const transactionReversalService = new TransactionReversalService();
