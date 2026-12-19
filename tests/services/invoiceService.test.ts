jest.mock("../../src/config/database", () => ({ pool: { query: jest.fn() } }));
jest.mock("../../src/models/transaction", () => ({}));
jest.mock("../../src/models/users", () => ({}));
jest.mock("../../src/services/currency", () => ({ currencyService: {} }));

import { pool } from "../../src/config/database";
import { InvoiceService } from "../../src/services/invoiceService";

const query = pool.query as jest.Mock;
const user = { id: "user-12345678", phoneNumber: "+237670000000", email: "u@example.com" } as any;
const transaction = {
  id: "tx-1",
  referenceNumber: "TXN-1",
  type: "deposit",
  amount: "100",
  provider: "mtn",
  currency: "XAF",
  createdAt: new Date("2026-03-15T00:00:00Z"),
} as any;

/** In-memory invoices table enforcing the two unique indexes. */
function fakeInvoicesTable() {
  const rows: any[] = [];
  query.mockImplementation(async (sql: string, p: any[] = []) => {
    if (sql.includes("generate_invoice_number")) {
      return { rows: [{ generate_invoice_number: `INV-${Math.random()}` }] };
    }
    if (sql.includes("INSERT INTO invoices")) {
      const row = {
        id: `inv-${rows.length + 1}`,
        invoice_number: p[0],
        user_id: p[1],
        billing_month: p[4],
        billing_year: p[5],
        transaction_id: p[14],
        invoice_type: p[15],
      };
      const duplicate = (constraint: string) =>
        Object.assign(new Error("duplicate key"), { code: "23505", constraint });
      if (row.transaction_id) {
        if (rows.some((r) => r.transaction_id === row.transaction_id && r.invoice_type === row.invoice_type)) {
          throw duplicate("uq_invoices_transaction_type");
        }
      } else if (
        rows.some((r) => !r.transaction_id && r.user_id === row.user_id && r.billing_month === row.billing_month && r.billing_year === row.billing_year)
      ) {
        throw duplicate("uq_invoices_user_period");
      }
      rows.push(row);
      return { rows: [row] };
    }
    if (sql.includes("invoice_type = $2")) {
      return { rows: rows.filter((r) => r.transaction_id === p[0] && r.invoice_type === p[1]) };
    }
    return {
      rows: rows.filter((r) => !r.transaction_id && r.user_id === p[0] && r.billing_month === p[1] && r.billing_year === p[2]),
    };
  });
  return rows;
}

describe("InvoiceService duplicate prevention", () => {
  const service = new InvoiceService();

  beforeEach(() => query.mockReset());

  it("stores one invoice for concurrent requests on the same transaction", async () => {
    const rows = fakeInvoicesTable();

    const results = await Promise.all([
      service.generateAndStoreTransactionInvoice(user, transaction),
      service.generateAndStoreTransactionInvoice(user, transaction),
    ]);

    expect(rows).toHaveLength(1);
    expect(results[0].id).toBe(results[1].id);
    expect(results.map((r) => r.created).sort()).toEqual([false, true]);
    expect(rows[0]).toMatchObject({ transaction_id: "tx-1", invoice_type: "transaction", billing_month: 3 });
  });

  it("stores one monthly invoice for concurrent job runs", async () => {
    const rows = fakeInvoicesTable();

    const results = await Promise.all([
      service.generateAndStoreInvoice(user, 3, 2026, [transaction]),
      service.generateAndStoreInvoice(user, 3, 2026, [transaction]),
    ]);

    expect(rows).toHaveLength(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
  });

  it("allows a monthly and a transaction invoice in the same period", async () => {
    const rows = fakeInvoicesTable();

    await service.generateAndStoreTransactionInvoice(user, transaction);
    const monthly = await service.generateAndStoreInvoice(user, 3, 2026, [transaction]);

    expect(monthly.created).toBe(true);
    expect(rows).toHaveLength(2);
  });

  it("rethrows unrelated database errors", async () => {
    const error = Object.assign(new Error("duplicate number"), {
      code: "23505",
      constraint: "invoices_invoice_number_key",
    });
    query.mockImplementation(async (sql: string) => {
      if (sql.includes("INSERT")) throw error;
      if (sql.includes("generate_invoice_number")) return { rows: [{ generate_invoice_number: "INV-1" }] };
      return { rows: [] };
    });

    await expect(service.generateAndStoreTransactionInvoice(user, transaction)).rejects.toBe(error);
  });
});
