jest.mock("../../config/database", () => ({
  pool: { query: jest.fn() },
}));

jest.mock("../layeredCache", () => ({
  layeredCache: {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn(),
    del: jest.fn(),
    delPattern: jest.fn(),
  },
}));

import { pool } from "../../config/database";
import { FeeService } from "../feeService";
import { layeredCache } from "../layeredCache";

const mockPool = pool as jest.Mocked<typeof pool>;
const mockCache = layeredCache as jest.Mocked<typeof layeredCache>;

describe("FeeService validation", () => {
  let service: FeeService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.get.mockResolvedValue(null);
    service = new FeeService();
  });

  it("rejects inverted fee bounds before creating a configuration", async () => {
    await expect(
      service.createConfiguration(
        {
          name: "Invalid",
          feePercentage: 1,
          feeMinimum: 1000,
          feeMaximum: 10,
        },
        "admin",
      ),
    ).rejects.toThrow("feeMinimum must be <= feeMaximum");

    expect(mockPool.query).not.toHaveBeenCalled();
  });

  it("rejects invalid bounds loaded from the database", async () => {
    mockPool.query.mockResolvedValueOnce({
      rows: [{ feeMinimum: "1000", feeMaximum: "10" }],
    } as any);

    await expect(service.getActiveConfiguration()).rejects.toThrow(
      "feeMinimum must be <= feeMaximum",
    );
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it("rejects an invalid cached active configuration", async () => {
    mockCache.get.mockResolvedValueOnce({
      feeMinimum: 1000,
      feeMaximum: 10,
    } as any);

    await expect(service.getActiveConfiguration()).rejects.toThrow(
      "feeMinimum must be <= feeMaximum",
    );
    expect(mockPool.query).not.toHaveBeenCalled();
  });

  it("validates partial updates against the existing fee bounds", async () => {
    mockCache.get.mockImplementation(async (key) =>
      key === "fee_config:config-id"
        ? ({ feeMinimum: 5, feeMaximum: 10 } as any)
        : null,
    );

    await expect(
      service.updateConfiguration("config-id", { feeMinimum: 20 }, "admin"),
    ).rejects.toThrow("feeMinimum must be <= feeMaximum");

    expect(mockPool.query).not.toHaveBeenCalled();
  });
});
