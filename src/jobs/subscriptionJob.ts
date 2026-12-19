import subscriptionModel from "../models/subscription";
import { TransactionModel } from "../models/transaction";
import { addTransactionJob } from "../queue/transactionQueue";
import { decrypt } from "../utils/encryption";
import { queryWrite } from "../config/database";
import logger from "../utils/logger";

const transactionModel = new TransactionModel();

export async function runSubscriptionJob(): Promise<void> {
  logger.info("[subscriptions] Checking for due subscriptions");
  const subs = await subscriptionModel.getDueSubscriptions(200);
  if (!subs.length) {
    logger.info("[subscriptions] No due subscriptions");
    return;
  }

  for (const s of subs) {
    try {
      // Create a transaction record linked to this subscription
      const phoneEncrypted = s.phone_number ? s.phone_number : null;
      const phoneNumber = phoneEncrypted ? decrypt(String(phoneEncrypted)) : null;
      const tx = await transactionModel.create({
        type: "deposit",
        amount: s.amount,
        currency: s.currency,
        phoneNumber: phoneNumber,
        provider: (s.metadata && s.metadata.provider) || "",
        status: "pending",
        userId: s.user_id ?? null,
        metadata: { subscription_id: s.id },
        notes: `Recurring collection for subscription ${s.id}`,
      });

      // Record subscription attempt audit
      await subscriptionModel.recordAttempt(s.id, tx?.id ?? null, 1, "pending");

      // Enqueue job to process the transaction
      await addTransactionJob({
        transactionId: tx.id,
        type: "deposit",
        amount: String(s.amount),
        phoneNumber: tx.phoneNumber || "",
        provider: tx.provider || (s.metadata && s.metadata.provider) || "",
        stellarAddress: tx.stellarAddress || "",
      });

      // Advance next_run_at according to interval using a parameterized
      // approach so the interval value never reaches the SQL string directly.
      // (#1069 - fix SQL injection via string interpolation)
      const intervalMap: Record<string, string> = {
        daily: "1 day",
        weekly: "7 days",
        monthly: "1 month",
      };
      const pgInterval = intervalMap[s.interval] ?? "1 month";
      await queryWrite(
        `UPDATE subscriptions SET last_run_at = NOW(), next_run_at = NOW() + $2::interval, updated_at = NOW() WHERE id = $1`,
        [s.id, pgInterval],
      );
      logger.info(
        { subscriptionId: s.id, transactionId: tx.id },
        "[subscriptions] Scheduled transaction for subscription",
      );
    } catch (err) {
      logger.error(
        { subscriptionId: s.id, err },
        "[subscriptions] Error processing subscription",
      );
    }
  }
}
