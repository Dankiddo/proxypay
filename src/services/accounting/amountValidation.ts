/**
 * Amount-consistency validation for accounting postings.
 *
 * When a transfer is posted to an accounting provider (QuickBooks/Xero
 * invoice, bill, sales receipt or journal), its amount must match the
 * invoice / transaction total it claims to settle. A mismatch — whether
 * accidental or malicious — would corrupt the accounting records, so the
 * posting is rejected before anything is enqueued or sent.
 */

export type AmountInput = number | string;

/** Converts an amount to integer cents, or returns null when invalid. */
export function amountToCents(amount: AmountInput): number | null {
  if (typeof amount === "string") {
    const trimmed = amount.trim();
    // Exact decimal parsing: at most two fractional digits, no exponent
    // or thousands separators, so "1,000.00" / "1e3" cannot slip through.
    if (!/^-?\d+(\.\d{1,2})?$/.test(trimmed)) return null;
    const negative = trimmed.startsWith("-");
    const [whole, fraction = ""] = trimmed.replace("-", "").split(".");
    const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
    return negative ? -cents : cents;
  }
  if (typeof amount !== "number" || !Number.isFinite(amount)) return null;
  return Math.round(amount * 100);
}

/**
 * Asserts that a transfer amount matches the invoice/transaction total,
 * compared exactly to the cent.
 *
 * @throws Error("Transfer amount doesn't match invoice") on any mismatch
 *         or unparseable amount.
 */
export function assertTransferAmountMatchesInvoice(
  transferAmount: AmountInput,
  invoiceTotal: AmountInput,
): void {
  const transferCents = amountToCents(transferAmount);
  const invoiceCents = amountToCents(invoiceTotal);
  if (transferCents === null || invoiceCents === null || transferCents !== invoiceCents) {
    throw new Error("Transfer amount doesn't match invoice");
  }
}

/** Extracts a declared invoice total from a sync payload, when present. */
export function declaredInvoiceTotal(payload: unknown): AmountInput | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  for (const key of ["invoiceTotal", "invoice_total", "totalAmount", "total"]) {
    const value = record[key];
    if (typeof value === "number" || typeof value === "string") return value;
  }
  return undefined;
}
