import { pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export const callbackIdempotency = pgTable(
  "callback_idempotency",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    provider: text("provider").notNull(),
    payloadHash: text("payload_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    providerPayloadHashUnique: uniqueIndex(
      "callback_idempotency_provider_payload_hash_unique",
    ).on(table.provider, table.payloadHash),
  }),
);
