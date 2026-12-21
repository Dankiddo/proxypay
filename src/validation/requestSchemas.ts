/**
 * Shared strict Zod schemas for request bodies across the API.
 *
 * All schemas use `.strict()` so requests containing unexpected fields are
 * rejected (issue #1070). Routes import these and pass them to
 * `validateRequest` / `validateQuery` / `validateParams`.
 */

import { z } from "zod";

/** POST /api/transactions/deposit and POST /api/transactions/withdraw */
export const transactionBodySchema = z
  .object({
    amount: z.number().positive("Amount must be a positive number"),
    phoneNumber: z
      .string()
      .regex(/^\+?\d{10,15}$/, "Invalid phone number format"),
    provider: z.enum(["MTN", "AIRTEL", "ORANGE"], {
      message: "Provider must be one of: MTN, AIRTEL, ORANGE",
    }),
    stellarAddress: z
      .string()
      .min(1, "stellarAddress is required")
      .max(60, "stellarAddress is too long"),
    userId: z.string().nonempty("userId is required"),
  })
  .strict();

export type TransactionBodyRequest = z.infer<typeof transactionBodySchema>;

/** PATCH /api/users/profile (display name) */
export const updateDisplayNameSchema = z
  .object({
    displayName: z
      .string()
      .trim()
      .min(1, "displayName is required")
      .max(120, "displayName must be 120 characters or fewer"),
  })
  .strict();

export type UpdateDisplayNameRequest = z.infer<typeof updateDisplayNameSchema>;

/** POST /api/merchants (create merchant) */
export const createMerchantSchema = z
  .object({
    businessName: z.string().trim().min(1, "businessName is required"),
    email: z.string().email("Invalid email address"),
    phoneNumber: z
      .string()
      .regex(/^\+?\d{10,15}$/, "Invalid phone number format"),
  })
  .strict();

export type CreateMerchantRequest = z.infer<typeof createMerchantSchema>;

/** POST /api/disputes (create dispute) */
export const createDisputeSchema = z
  .object({
    transactionId: z.string().nonempty("transactionId is required"),
    reason: z.string().trim().min(1, "reason is required").max(500),
    amount: z.number().nonnegative("amount must be non-negative"),
  })
  .strict();

export type CreateDisputeRequest = z.infer<typeof createDisputeSchema>;

/** POST /api/disputes/:disputeId/resolve */
export const disputeResolveSchema = z
  .object({
    action: z.enum(["reverse", "uphold"], {
      message: 'action must be one of: reverse, uphold',
    }),
    resolution: z.string().trim().min(1, "resolution is required"),
    adminId: z.string().nonempty("adminId is required").optional(),
  })
  .strict();

export type DisputeResolveRequest = z.infer<typeof disputeResolveSchema>;

/** POST /api/invoices (create invoice) */
export const createInvoiceSchema = z
  .object({
    customerName: z.string().trim().min(1, "customerName is required"),
    customerEmail: z.string().email("Invalid customer email"),
    amount: z.number().positive("Amount must be a positive number"),
    currency: z.string().length(3, "currency must be a 3-letter code"),
  })
  .strict();

export type CreateInvoiceRequest = z.infer<typeof createInvoiceSchema>;

/** Common pagination query schema */
export const paginationQuerySchema = z
  .object({
    page: z
      .string()
      .optional()
      .transform((val) => (val ? Number.parseInt(val, 10) : 1))
      .refine((n) => Number.isInteger(n) && n > 0, "page must be a positive integer"),
    limit: z
      .string()
      .optional()
      .transform((val) => (val ? Number.parseInt(val, 10) : 20))
      .refine((n) => Number.isInteger(n) && n > 0 && n <= 100, "limit must be between 1 and 100"),
  })
  .strict();

export type PaginationQuery = z.infer<typeof paginationQuerySchema>;
