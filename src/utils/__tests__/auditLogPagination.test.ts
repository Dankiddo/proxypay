import {
  DEFAULT_AUDIT_LOG_PAGE_LIMIT,
  MAX_AUDIT_LOG_PAGE_LIMIT,
  normalizeAuditLogPagination,
} from "../auditLogPagination";

describe("normalizeAuditLogPagination", () => {
  it("applies the default limit and zero offset when none are given", () => {
    expect(normalizeAuditLogPagination()).toEqual({
      limit: DEFAULT_AUDIT_LOG_PAGE_LIMIT,
      offset: 0,
    });
  });

  it("caps the limit at the max", () => {
    expect(normalizeAuditLogPagination(10_000_000).limit).toBe(
      MAX_AUDIT_LOG_PAGE_LIMIT,
    );
  });

  it("keeps a limit within bounds", () => {
    expect(normalizeAuditLogPagination(250, 40)).toEqual({ limit: 250, offset: 40 });
  });

  it.each([0, -5, NaN, Infinity, null])("falls back to the default for limit %p", (l) => {
    expect(normalizeAuditLogPagination(l as number).limit).toBe(
      DEFAULT_AUDIT_LOG_PAGE_LIMIT,
    );
  });

  it.each([-1, NaN, Infinity, null])("uses offset 0 for %p", (o) => {
    expect(normalizeAuditLogPagination(10, o as number).offset).toBe(0);
  });

  it("truncates fractional values", () => {
    expect(normalizeAuditLogPagination(10.9, 3.7)).toEqual({ limit: 10, offset: 3 });
  });

  it("honours custom default and max", () => {
    const opts = { defaultLimit: 50, maxLimit: 200 };
    expect(normalizeAuditLogPagination(undefined, undefined, opts).limit).toBe(50);
    expect(normalizeAuditLogPagination(5000, 0, opts).limit).toBe(200);
  });
});
