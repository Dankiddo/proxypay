import { TransactionModel, TransactionStatus } from "../models/transaction";
import { pool } from "../config/database";
import Decimal from "decimal.js";
import logger from "../utils/logger";

export const MIN_WITHDRAWAL_AMOUNT = 1;

function normalizeCurrency(currency: string): string {
  if (typeof currency !== "string") {
    throw new Error("Currency is required");
  }

  const normalizedCurrency = currency.trim().toUpperCase();
  if (!normalizedCurrency) {
    throw new Error("Currency is required");
  }
  return normalizedCurrency;
}

export class TransactionService {
  constructor(private txModel: TransactionModel) {}

  async findByUserId(userId: string) {
    return await this.txModel.findByUserId(userId);
  }

  // ============================================================================
  // WITHDRAWAL LOGIC
  // ============================================================================
  async withdraw(payload: {
    userId: string;
    amount: number;
    currency: string;
    provider?: string;
    destinationAccount?: string;
    [key: string]: any;
  }) {
    if (!Number.isFinite(payload.amount)) {
      throw new Error("Amount must be a finite number");
    }

    if (payload.amount < 0) {
      throw new Error("Amount cannot be negative");
    }

    if (payload.amount < MIN_WITHDRAWAL_AMOUNT) {
      throw new Error("Amount too small");
    }

    const currency = normalizeCurrency(payload.currency);
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      // ISSUE 1 & 2 FIX: Lock user row inside the transaction to prevent double-spend race conditions
      // This also ensures we read the balance with an exclusive lock that is held until COMMIT
      const user = await client.query(
        `SELECT id, balance FROM users WHERE id = $1 FOR UPDATE`,
        [payload.userId],
      );

      if (user.rows.length === 0) {
        throw new Error("User not found");
      }

      // ISSUE 4 FIX: Convert balance to Decimal for precise financial calculations
      const currentBalance = new Decimal(user.rows[0].balance || "0");

      // ISSUE 2 FIX: Move fee lookup and calculation inside the transaction
      // Lock the fee configuration row with FOR UPDATE to prevent mid-transaction changes
      const feeResult = await this.calculateWithdrawalFeeWithLock(
        client,
        new Decimal(payload.amount),
        currency,
      );

      const fee = feeResult.fee;
      const totalDeduction = feeResult.totalDeduction;

      // Check sufficient balance using Decimal for precision
      if (currentBalance.lessThan(payload.amount)) {
        throw new Error("Insufficient balance");
      }

      if (currentBalance.lessThan(totalDeduction)) {
        throw new Error(
          `Insufficient balance. Required: ${totalDeduction.toString()} (amount: ${payload.amount} + fee: ${fee.toString()}), available: ${currentBalance.toString()}`,
        );
      }

      // Deduct from user balance atomically inside the transaction using Decimal
      const deductionAmount = totalDeduction.toNumber();
      const updateResult = await client.query(
        `UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $1 RETURNING balance`,
        [deductionAmount, payload.userId],
      );

      if (updateResult.rowCount === 0) {
        throw new Error("Insufficient balance");
      }

      // Create withdrawal transaction
      const transaction = await this.txModel.create({
        userId: payload.userId,
        amount: payload.amount,
        currency,
        type: "withdraw",
        status: TransactionStatus.Pending,
        phoneNumber: payload.phoneNumber ?? payload.destinationAccount ?? "",
        stellarAddress: payload.stellarAddress ?? payload.destinationAccount ?? "",
        provider: payload.provider || "mtn",
        fee: fee.toNumber(),
        metadata: {
          provider: payload.provider || "mtn",
          destination_account: payload.destinationAccount,
          fee_breakdown: {
            amount: payload.amount,
            fee: fee.toNumber(),
            total: totalDeduction.toNumber(),
          },
          ...payload,
          currency,
        },
      }, client);

      if (!transaction?.id) {
        throw new Error("Withdrawal transaction was not created");
      }

      // Log to withdrawal ledger
      await client.query(
        `INSERT INTO withdrawal_ledger
          (transaction_id, user_id, amount, fee, currency, provider, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
        [
          transaction.id,
          payload.userId,
          payload.amount,
          fee.toNumber(),
          currency,
          payload.provider || "mtn",
          "pending",
        ],
      );

      await client.query("COMMIT");

      return {
        success: true,
        transaction,
        fee: fee.toNumber(),
        totalDeduction: totalDeduction.toNumber(),
        newBalance: currentBalance.minus(totalDeduction).toNumber(),
      };
    } catch (error) {
      logger.error(
        { error, userId: payload.userId, amount: payload.amount },
        "Withdrawal failed",
      );
      throw error;
    } finally {
      // Ensure the transaction is rolled back (if still open) and the client
      // is always released, even if ROLLBACK itself throws (#1064).
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback errors (e.g. no transaction in progress after COMMIT).
      }
      client.release();
    }
  }

  /**
   * Calculate withdrawal fee inside a transaction with row locking
   * ISSUE 2 FIX: Acquire exclusive lock on fee config to ensure consistency
   * ISSUE 4 FIX: Use Decimal for precise financial arithmetic
   */
  private async calculateWithdrawalFeeWithLock(
    client: any,
    amount: Decimal,
    currency: string,
  ): Promise<{ fee: Decimal; totalDeduction: Decimal }> {
    const result = await client.query(
      `SELECT fee_fixed, fee_percent FROM fee_configurations
       WHERE type = 'withdrawal' AND (UPPER(currency) = $1 OR UPPER(currency) = 'ALL')
       ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
      [currency],
    );

    let fee: Decimal;

    if (result.rows.length === 0) {
      // Default fee: 1% with $0.50 minimum, using Decimal
      fee = Decimal.max(new Decimal("0.5"), amount.times(new Decimal("0.01")));
    } else {
      const config = result.rows[0];
      const fixedFee = new Decimal(config.fee_fixed || "0");
      const percentFee = amount.times(new Decimal(config.fee_percent || "0.01"));

      if (
        !fixedFee.isFinite() ||
        !percentFee.isFinite() ||
        fixedFee.isNegative() ||
        percentFee.isNegative()
      ) {
        throw new Error("Fee configuration values must be finite and non-negative");
      }

      fee = Decimal.max(fixedFee, percentFee);
    }

    // Round to 2 decimal places (cents)
    fee = fee.toDecimalPlaces(2);
    const totalDeduction = amount.plus(fee);

    return { fee, totalDeduction };
  }
}