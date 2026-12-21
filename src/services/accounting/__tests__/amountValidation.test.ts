import {
  amountToCents,
  assertTransferAmountMatchesInvoice,
  declaredInvoiceTotal,
} from "../amountValidation";

describe("assertTransferAmountMatchesInvoice (#1129)", () => {
  it("accepts equal amounts across string/number forms", () => {
    expect(() => assertTransferAmountMatchesInvoice("100.00", 100)).not.toThrow();
    expect(() => assertTransferAmountMatchesInvoice(0.1 + 0.2, "0.30")).not.toThrow();
  });

  it("throws when the transfer amount differs from the invoice total", () => {
    expect(() => assertTransferAmountMatchesInvoice("99.99", "100.00")).toThrow(
      "Transfer amount doesn't match invoice",
    );
    expect(() => assertTransferAmountMatchesInvoice(100.01, 100)).toThrow(
      "Transfer amount doesn't match invoice",
    );
  });

  it("throws on unparseable amounts instead of posting them", () => {
    expect(() => assertTransferAmountMatchesInvoice("1,000.00", "1000.00")).toThrow();
    expect(() => assertTransferAmountMatchesInvoice("abc", "100.00")).toThrow();
    expect(() => assertTransferAmountMatchesInvoice(Number.NaN, 100)).toThrow();
  });
});

describe("amountToCents", () => {
  it("parses decimal strings exactly", () => {
    expect(amountToCents("10.5")).toBe(1050);
    expect(amountToCents("-3.07")).toBe(-307);
    expect(amountToCents("10.005")).toBeNull();
  });
});

describe("declaredInvoiceTotal", () => {
  it("reads invoiceTotal/total fields when present", () => {
    expect(declaredInvoiceTotal({ invoiceTotal: "90.00" })).toBe("90.00");
    expect(declaredInvoiceTotal({ total: 42 })).toBe(42);
    expect(declaredInvoiceTotal({ amount: "1.00" })).toBeUndefined();
    expect(declaredInvoiceTotal(null)).toBeUndefined();
  });
});
